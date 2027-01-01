import {
  Alert02Icon,
  Folder01Icon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { formatLocale } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import {
  desktopReuseApi,
  type ReuseApi,
  type ReuseCommand,
  type ReuseView,
  type VisionReceipt,
} from "./model-reuse-client";
import { modelReuseMessages as m } from "./model-reuse.messages";

interface Choice {
  action: "confirm" | "cancel";
  token: string;
}

export function VisionLoadChoice({
  receipt,
  busy,
  onChoose,
}: {
  receipt: VisionReceipt;
  busy: boolean;
  onChoose: (choice: Choice) => void;
}) {
  const t = useT();
  if (receipt.released !== true || !receipt.token) return null;
  return (
    <section
      role="alert"
      className="min-w-0 rounded-xl border border-app-warning/35 bg-[var(--app-status-warning-surface)] p-4 text-sm text-foreground"
    >
      <div className="flex items-start gap-2">
        <Icon
          icon={Alert02Icon}
          size={18}
          className="mt-0.5 shrink-0 text-app-warning"
        />
        <div className="min-w-0 space-y-1.5 leading-relaxed [overflow-wrap:anywhere]">
          <h3 className="font-semibold text-balance">
            {t(receipt.code === "vision_memory" ? m.memory : m.projector, {
              model: receipt.model,
            })}
          </h3>
          <p className="text-balance">{t(m.released)}</p>
          <p className="text-balance text-muted-foreground">{t(m.consent)}</p>
        </div>
      </div>
      <div className="mt-3 flex flex-wrap justify-end gap-2">
        <Button
          disabled={busy}
          onClick={() => onChoose({ action: "cancel", token: receipt.token })}
        >
          {t(m.cancel)}
        </Button>
        <Button
          disabled={busy}
          tone="primary"
          data-voice-risk="never"
          onClick={() => onChoose({ action: "confirm", token: receipt.token })}
        >
          {t(m.confirm)}
        </Button>
      </div>
    </section>
  );
}

function DirectoryList({
  view,
  busy,
  run,
}: {
  view: ReuseView;
  busy: boolean;
  run: (command: ReuseCommand) => void;
}) {
  const t = useT();
  const sizes = new Intl.NumberFormat(formatLocale());
  return (
    <>
      {view.directories.map((dir) => {
        const models = view.models.filter((model) => model.source === dir.id);
        return (
          <div
            className="mt-3 space-y-2 rounded-lg border border-border bg-muted/35 p-3"
            key={dir.id}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Icon
                  icon={Folder01Icon}
                  className="shrink-0 text-muted-foreground"
                />
                <bdi className="min-w-0 font-medium [overflow-wrap:anywhere]">
                  {dir.name}
                </bdi>
                <span className="rounded-md bg-app-success/10 px-2 py-1 text-xs font-medium text-app-success">
                  {t(m.source)}
                </span>
              </div>
              <Button
                size="compact"
                tone="ghost"
                data-voice-risk="never"
                disabled={busy}
                className="ml-auto"
                onClick={() => run({ action: "remove", id: dir.id })}
              >
                {t(m.remove)}
              </Button>
            </div>
            {dir.unavailable ? (
              <p className="text-xs text-app-warning">{t(m.unavailable)}</p>
            ) : null}
            {models.length === 0 && !dir.unavailable ? (
              <p className="text-xs text-muted-foreground">{t(m.empty)}</p>
            ) : null}
            {models.map((model) => (
              <div
                className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-t border-border pt-2"
                key={model.id}
              >
                <bdi className="min-w-0 [overflow-wrap:anywhere]">
                  {model.name}
                </bdi>
                <span className="flex flex-wrap gap-x-3 text-xs text-muted-foreground tabular-nums">
                  <span>{model.format}</span>
                  <span>{t(m.bytes, { size: sizes.format(model.bytes) })}</span>
                </span>
              </div>
            ))}
          </div>
        );
      })}
      {view.duplicates > 0 ? (
        <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
          {t(m.duplicates, { count: view.duplicates })}
        </p>
      ) : null}
    </>
  );
}

function ReuseControls({ api, scope }: { api: ReuseApi; scope: string }) {
  const t = useT();
  const client = useQueryClient();
  const key = ["local-model-reuse", scope] as const;
  const dirs = useQuery({
    queryKey: [...key, "folders"],
    queryFn: () => api({ action: "list" }),
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const choices = useQuery({
    queryKey: [...key, "offers"],
    queryFn: () => api({ action: "pending" }),
    retry: false,
    gcTime: 0,
    refetchInterval: 3000,
  });
  const running = useRef(false);
  const update = useMutation({
    mutationFn: (command: ReuseCommand) => api(command),
    retry: false,
    onSuccess: async (result, request) => {
      const choosing =
        request.action === "confirm" || request.action === "cancel";
      const queryKey = [...key, choosing ? "offers" : "folders"];
      await client.cancelQueries({ queryKey });
      if (result.ok) client.setQueryData(queryKey, result);
      else if (choosing) await client.invalidateQueries({ queryKey });
    },
    onSettled: () => {
      running.current = false;
    },
  });
  function run(command: ReuseCommand) {
    if (running.current) return;
    running.current = true;
    update.mutate(command);
  }
  const result = update.data;
  const command = update.variables?.action;
  const decision = command === "confirm" || command === "cancel";
  const failed =
    update.isError ||
    (result && !result.ok && result.code !== "PICK_CANCELLED");
  const view = dirs.data?.ok ? dirs.data.data : undefined;
  const busy = update.isPending;
  return (
    <div className="grid min-w-0 gap-4 text-sm text-foreground">
      <section className="min-w-0 rounded-xl border border-border bg-card p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="flex min-w-0 items-start gap-2 font-semibold text-balance">
            <Icon
              icon={Shield01Icon}
              className="mt-0.5 shrink-0 text-muted-foreground"
              size={18}
            />
            {t(m.title)}
          </h3>
          <div className="ml-auto flex flex-wrap justify-end gap-2">
            {view?.directories.length || !view ? (
              <Button
                size="compact"
                disabled={busy || dirs.isFetching}
                onClick={() => run({ action: "list" })}
              >
                {t(m.refresh)}
              </Button>
            ) : null}
            <Button
              disabled={busy || dirs.isFetching}
              size="compact"
              data-voice-risk="never"
              onClick={() => run({ action: "add" })}
            >
              {t(m.add)}
            </Button>
          </div>
        </div>
        <p className="mt-2 text-balance text-xs leading-relaxed text-muted-foreground">
          {t(m.safety)}
        </p>
        {view ? <DirectoryList view={view} run={run} busy={busy} /> : null}
        {dirs.isError || dirs.data?.ok === false || (failed && !decision) ? (
          <p role="alert" className="mt-2 text-app-warning">
            {t(m.failed)}
          </p>
        ) : null}
      </section>
      {choices.data?.ok
        ? choices.data.data.pending?.map((receipt) => (
            <VisionLoadChoice
              key={receipt.token}
              receipt={receipt}
              busy={busy}
              onChoose={run}
            />
          ))
        : null}
      {decision && !busy ? (
        <p role="status" className="text-sm text-muted-foreground">
          {t(failed ? m.refused : command === "cancel" ? m.cancelled : m.ready)}
        </p>
      ) : null}
    </div>
  );
}

export function ModelReusePanel({ scope }: { scope: string }) {
  const api = desktopReuseApi();
  return api ? <ReuseControls api={api} scope={scope} key={scope} /> : null;
}
