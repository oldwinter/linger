import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import * as teamHub from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import {
  cancelBatch,
  executeRows,
  restoreBatch,
  type Action,
  type Batch,
} from "./batch";
import { BatchResults } from "./batch-results";
import { batchMessages as m } from "./batch-rows.messages";
import { BatchSetup } from "./batch-setup";
import {
  batchStorageKey,
  openBatchStorage,
  subscribeBatchRows,
} from "./batch-storage";
import { parseTable, renderInputs } from "./table";

const path = "/v0/tenants/{tenantId}/agents/{agentId}/batch-rows";

interface Scope {
  accountId: string;
  tenantId: string;
  agentId: string;
}

export default function BatchDialog({
  name,
  onClose,
  ...scope
}: Scope & { name: string; onClose: () => void }) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const { accountId, tenantId, agentId } = scope;
  const access = useQuery({
    queryKey: ["teamhub", tenantId, agentId, "batch-rows", accountId],
    queryFn: ({ signal }) =>
      teamHub.teamHubData(
        client.api.GET(path, {
          params: { path: { tenantId, agentId } },
          signal,
          cache: "no-store",
        }),
      ),
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: "always",
  });
  const refresh = () => void access.refetch();
  const models = Array.isArray(access.data?.models)
    ? access.data.models.filter(
        (item): item is string => typeof item === "string" && !!item,
      )
    : [];
  return (
    <ModalDialog
      size="xl"
      title={t(m.title, { name })}
      description={t(m.scope)}
      onClose={onClose}
    >
      <div className="px-4 py-4 text-sm text-foreground sm:px-6">
        {access.isError ? (
          <div role="alert" className="grid gap-2">
            {access.error instanceof TeamHubError && access.error.status === 403
              ? t(m.denied)
              : t(m.unavailable)}
            <Button onClick={refresh}>{t(m.refresh)}</Button>
          </div>
        ) : access.data && access.isFetchedAfterMount ? (
          <Workspace
            key={`${accountId}:${tenantId}:${agentId}`}
            {...scope}
            models={models}
            revision={access.data.revision}
            refresh={refresh}
          />
        ) : (
          <p role="status">{t(m.loading)}</p>
        )}
      </div>
    </ModalDialog>
  );
}

function open(key: string) {
  try {
    const storage = openBatchStorage(key);
    try {
      return {
        storage,
        batch: storage.raw ? restoreBatch(storage.raw) : undefined,
        invalid: false,
      };
    } catch {
      return { storage, batch: undefined, invalid: true };
    }
  } catch {
    return { storage: undefined, batch: undefined, invalid: false };
  }
}

function Workspace({
  accountId,
  tenantId,
  agentId,
  models,
  revision,
  refresh,
}: Scope & {
  models: string[];
  revision: number;
  refresh: () => void;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const key = batchStorageKey(accountId, tenantId, agentId);
  const [initial] = useState(() => open(key));
  const [invalid, setInvalid] = useState(initial.invalid);
  const [batch, setBatch] = useState(initial.batch);
  const [draft, setDraft] = useState<Batch>();
  const [error, setError] = useState<"storage" | "busy" | "access">();
  const [active, setActive] = useState<"running" | "pausing">();
  const current = useRef<{
    controller: AbortController;
    pause: boolean;
  } | null>(null);
  const latest = useRef(batch);

  useEffect(() => {
    const stop = subscribeBatchRows(() => {
      if (!initial.storage?.isCurrent()) {
        current.current?.controller.abort();
        setError("storage");
      }
    });
    return () => {
      stop();
      current.current?.controller.abort();
    };
  }, [initial.storage]);

  function save(next: Batch | undefined) {
    if (!initial.storage) throw new Error("No storage");
    initial.storage.write(next ?? null);
    latest.current = next;
    setBatch(next);
  }

  async function run(start: Batch, action: Action) {
    if (
      current.current ||
      revision !== start.revision ||
      !models.includes(start.model)
    )
      return;
    const table = parseTable(start.source);
    if (typeof table === "string") return;
    const inputs = renderInputs(table, start.template);
    if (typeof inputs === "string") return;
    const control = {
      controller: new AbortController(),
      pause: false,
      get signal() {
        return this.controller.signal;
      },
    };
    current.current = control;
    setActive("running");
    setError(undefined);
    const execute = async () => {
      await executeRows(
        start,
        action,
        inputs,
        control,
        (next) => {
          const issue = next.rows.find(
            (row, i) =>
              row.issue && latest.current?.rows[i]?.issue !== row.issue,
          )?.issue;
          save(next);
          if (issue === "access") setError("access");
          if (issue === "offline" || issue === "access") refresh();
        },
        async (attempt, prompt) => {
          const data = await teamHub.teamHubData(
            client.api.POST(path, {
              params: {
                path: { tenantId, agentId },
                header: teamHub.idempotencyHeader(attempt),
              },
              body: { prompt, model: start.model, revision: start.revision },
              signal: control.signal,
            }),
          );
          return data.result;
        },
      );
    };
    try {
      if (navigator.locks)
        await navigator.locks.request(
          key,
          { ifAvailable: true },
          async (lock) => {
            if (!lock) {
              setError("busy");
              return;
            }
            await execute();
          },
        );
      else await execute();
    } catch {
      setError("storage");
    } finally {
      current.current = null;
      setActive(undefined);
    }
  }

  function cancel() {
    current.current?.controller.abort();
    if (latest.current)
      try {
        save(cancelBatch(latest.current));
      } catch {
        setError("storage");
      }
  }

  function reset(edit: boolean) {
    try {
      save(undefined);
      setDraft(edit ? batch : undefined);
      setInvalid(false);
      setError(undefined);
    } catch {
      setError("storage");
    }
  }

  if (!initial.storage || error === "storage" || error === "access")
    return (
      <p role="alert">{t(m[error === "access" ? "access" : "storage"])}</p>
    );
  if (invalid)
    return (
      <div role="alert">
        {t(m.invalidSave)}{" "}
        <Button data-voice-risk="never" onClick={() => reset(false)}>
          {t(m.clear)}
        </Button>
      </div>
    );
  return (
    <>
      {error ? <p role="alert">{t(m[error])}</p> : null}
      {batch ? (
        <BatchResults
          key={`results:${batch.revision}:${batch.model}:${batch.rows.length}`}
          batch={batch}
          active={active}
          changed={revision !== batch.revision}
          offline={!models.includes(batch.model)}
          refresh={refresh}
          reset={reset}
          run={(action) => void run(batch, action)}
          cancel={cancel}
          pause={() => {
            if (current.current) {
              current.current.pause = true;
              setActive("pausing");
            }
          }}
        />
      ) : (
        <BatchSetup
          key={
            draft ? `setup:draft:${draft.revision}` : `setup:fresh:${revision}`
          }
          draft={draft}
          models={models}
          revision={revision}
          disabled={!!active}
          refresh={refresh}
          start={(next) => void run(next, "sample")}
        />
      )}
    </>
  );
}
