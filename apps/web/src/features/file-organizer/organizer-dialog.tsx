import type {
  FileOrganizer,
  OrganizerBatch,
  OrganizerCommand,
  OrganizerItem,
  OrganizerResult,
  OrganizerRule,
  OrganizerView,
} from "@linger/service-kit/file-organizer";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { formatLocale } from "@/i18n/language";
import { useTranslation, useT } from "@/i18n/use-translation";
import { uxA11yW1Messages as a11y } from "@/i18n/ux-a11y-w1.messages";
import { formatDateTime } from "@/lib/date-format";
import { organizerMessages as m } from "./file-organizer.messages";

function Change({
  item,
  hideTarget = false,
}: {
  item: OrganizerItem;
  hideTarget?: boolean;
}) {
  const t = useT();
  return (
    <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 text-xs [overflow-wrap:anywhere]">
      <bdi>{item.source}</bdi>
      {!hideTarget && (
        <>
          <span className="text-muted-foreground">
            →{" "}
            <bdi>
              {item.folder}/{item.name}
            </bdi>
          </span>
          {item.issue && (
            <span className="text-destructive">{t(m[item.issue])}</span>
          )}
        </>
      )}
    </span>
  );
}

function Batch({
  batch,
  disabled,
  act,
}: {
  batch: OrganizerBatch;
  disabled: boolean;
  act: (action: "resume" | "undo") => void;
}) {
  const { language, t } = useTranslation();
  const createdLabel = formatDateTime(
    batch.created,
    undefined,
    formatLocale(language),
  );
  const moved = batch.items.filter((it) => it.state === "moved").length;
  const restored = batch.items.filter((it) => it.state === "restored").length;
  const pending = batch.items.length - moved - restored;
  const conflict = batch.items.some((it) => it.issue);
  return (
    <section className="space-y-2 border-t border-border py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-1">
          <h4 className="text-sm font-medium">{createdLabel}</h4>
          <p className="text-xs text-muted-foreground">
            {t(m.progress, { moved, restored, pending })}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {!batch.undoing &&
            !batch.stale &&
            batch.items.some((it) => it.state === "pending") && (
              <Button
                aria-label={t(a11y.resumeBatchTarget, { time: createdLabel })}
                size="compact"
                data-voice-risk="never"
                disabled={disabled}
                onClick={() => act("resume")}
              >
                {t(m.resume)}
              </Button>
            )}
          {moved > 0 && (
            <Button
              aria-label={t(
                batch.undoing
                  ? a11y.retryUndoBatchTarget
                  : a11y.undoBatchTarget,
                { time: createdLabel },
              )}
              size="compact"
              data-voice-risk="never"
              disabled={disabled}
              onClick={() => act("undo")}
            >
              {t(batch.undoing ? m.retry : m.undo)}
            </Button>
          )}
        </div>
      </div>
      {batch.stale && !batch.undoing && (
        <p className="text-xs text-destructive">{t(m.changed)}</p>
      )}
      {conflict && (
        <p role="alert" className="text-xs text-destructive">
          {t(m.partial)}
        </p>
      )}
      <ul className="max-h-40 divide-y divide-border overflow-y-auto">
        {batch.items.map((item) => (
          <li key={item.source} className="flex items-start gap-2 py-1.5">
            <Change item={item} />
            <span className="text-xs text-muted-foreground">
              {t(m[item.state])}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

export default function OrganizerDialog({
  invoke,
  tenantId,
  computerId,
  onClose,
}: {
  invoke: FileOrganizer;
  tenantId: string;
  computerId: string;
  onClose: () => void;
}) {
  const t = useT();
  const [view, setView] = useState<OrganizerView>();
  const [rules, setRules] = useState<OrganizerRule[]>([]);
  const [exclude, setExclude] = useState<string[]>([]);
  const [dirty, setDirty] = useState(false);
  const [pending, setPending] = useState<OrganizerCommand["action"]>();
  const [notice, setNotice] = useState<OrganizerResult["code"] | "saved">();
  const busy = useRef(false);
  const active = useRef<string | undefined>(undefined);
  const picking = useRef(false);
  useEffect(
    () => () => {
      if (active.current)
        void invoke({ action: "close", token: active.current }).catch(() => {});
      else if (picking.current)
        void invoke({ action: "cancelPick" }).catch(() => {});
    },
    [invoke],
  );

  async function send(command: OrganizerCommand) {
    if (busy.current) return;
    busy.current = true;
    picking.current = command.action === "pick";
    setPending(command.action);
    setNotice(undefined);
    try {
      const result = await invoke(command);
      if (result.code === "cancelled") return;
      setNotice(
        result.code ?? (command.action === "save" ? "saved" : undefined),
      );
      if (result.code === "denied" || result.code === "stopped") {
        setView(undefined);
        return;
      }
      if (result.view) {
        const next = result.view;
        active.current = next.token;
        setView(next);
        if (!result.code && command.action !== "history") {
          if (next.plan) setRules(next.plan.rules);
          if (command.action === "pick" || !next.plan) setExclude([]);
          setDirty(false);
        }
      }
    } catch {
      setNotice("failed");
    } finally {
      busy.current = false;
      picking.current = false;
      setPending(undefined);
    }
  }

  const plan = view?.plan;
  const selected =
    plan?.items.filter(
      (item) =>
        rules.some((rule) => rule.group === item.group && rule.enabled) &&
        !exclude.includes(item.source),
    ) ?? [];
  const conflict = selected.some((it) => it.issue);
  const applying =
    pending === "run" || pending === "undo" || pending === "resume";
  const refresh = (action: "save" | "preview") =>
    view && void send({ action, token: view.token, rules, exclude });
  function edit(group: string, patch: Partial<OrganizerRule>) {
    setRules(rules.map((r) => (r.group === group ? { ...r, ...patch } : r)));
    setDirty(true);
    setNotice(undefined);
  }
  return (
    <ModalDialog
      size="lg"
      title={t(m.title)}
      description={t(m.scope)}
      onClose={onClose}
      footer={
        <div className="flex w-full flex-wrap items-center justify-end gap-2">
          {pending ? (
            <>
              <span
                role="status"
                className="mr-auto text-xs text-muted-foreground"
              >
                {t(applying ? m.applying : m.working)}
              </span>
              <Button
                data-voice-risk="never"
                onClick={() =>
                  void invoke(
                    view
                      ? { action: "stop", token: view.token }
                      : { action: "cancelPick" },
                  ).catch(() => setNotice("failed"))
                }
              >
                {t(m.stop)}
              </Button>
            </>
          ) : (
            <>
              {view && (
                <Button
                  tone="ghost"
                  className="mr-auto"
                  data-voice-risk="never"
                  onClick={() =>
                    void send({ action: "pick", computerId, tenantId })
                  }
                >
                  {t(m.again)}
                </Button>
              )}
              {!view ? (
                <Button
                  tone="primary"
                  data-voice-risk="never"
                  onClick={() =>
                    void send({ action: "pick", computerId, tenantId })
                  }
                >
                  {t(m.pick)}
                </Button>
              ) : (
                <>
                  {plan && plan.items.length > 0 && (
                    <Button
                      data-voice-risk="never"
                      onClick={() => refresh("save")}
                    >
                      {t(m.save)}
                    </Button>
                  )}
                  <Button
                    tone={dirty || !plan ? "primary" : "secondary"}
                    onClick={() => refresh("preview")}
                  >
                    {t(m.preview)}
                  </Button>
                  {plan && plan.items.length > 0 && (
                    <Button
                      data-voice-risk="never"
                      tone="primary"
                      disabled={dirty || conflict || !selected.length}
                      onClick={() =>
                        void send({ action: "run", token: view.token })
                      }
                    >
                      {t(m.move, { count: selected.length })}
                    </Button>
                  )}
                </>
              )}
            </>
          )}
        </div>
      }
    >
      <div className="min-w-0 space-y-4 px-5 py-2 text-sm">
        {notice && notice !== "cancelled" && (
          <p
            role={notice === "saved" ? "status" : "alert"}
            className={
              notice === "saved" ? "text-app-success" : "text-destructive"
            }
          >
            {t(m[notice])}
          </p>
        )}
        {!view ? (
          <p className="text-muted-foreground">{t(m.hint)}</p>
        ) : (
          <>
            <h3 className="font-semibold [overflow-wrap:anywhere]">
              <bdi>{view.folder}</bdi>
            </h3>
            {plan && (
              <>
                {plan.items.length === 0 && <p>{t(m.empty)}</p>}
                {plan.skipped > 0 && (
                  <p className="text-xs text-muted-foreground">
                    {t(m.skipped, { count: plan.skipped })}
                  </p>
                )}
                {dirty ? (
                  <p role="status">{t(m.dirty)}</p>
                ) : (
                  conflict && (
                    <p role="alert" className="text-destructive">
                      {t(m.conflict)}
                    </p>
                  )
                )}
                {rules.map((rule) => {
                  const items = plan.items.filter(
                    (it) => it.group === rule.group,
                  );
                  if (!items.length) return null;
                  return (
                    <fieldset
                      key={rule.group}
                      disabled={!!pending}
                      className="min-w-0 space-y-3 border-t border-border pt-2"
                    >
                      <legend className="pr-2">
                        <label className="flex items-center gap-2 font-medium">
                          <input
                            type="checkbox"
                            checked={rule.enabled}
                            onChange={(e) =>
                              edit(rule.group, { enabled: e.target.checked })
                            }
                          />
                          {t(m.include, {
                            group: t(m[rule.group]),
                            count: items.length,
                          })}
                        </label>
                      </legend>
                      {rule.enabled && (
                        <>
                          <div className="grid min-w-0 gap-2 sm:grid-cols-2">
                            <Field
                              className="min-w-0"
                              label={t(m.folder)}
                              value={rule.folder}
                              maxLength={120}
                              onChange={(e) =>
                                edit(rule.group, { folder: e.target.value })
                              }
                            />
                            <Field
                              className="min-w-0"
                              label={t(m.prefix)}
                              value={rule.prefix}
                              maxLength={80}
                              onChange={(e) =>
                                edit(rule.group, { prefix: e.target.value })
                              }
                            />
                          </div>
                          <label className="flex items-center gap-2 text-xs text-muted-foreground">
                            <input
                              type="checkbox"
                              checked={rule.tidy}
                              onChange={(e) =>
                                edit(rule.group, { tidy: e.target.checked })
                              }
                            />
                            {t(m.tidy)}
                          </label>
                          <ul className="max-h-52 divide-y divide-border overflow-y-auto">
                            {items.map((item) => (
                              <li key={item.source}>
                                <label className="flex items-start gap-2 py-2">
                                  <input
                                    type="checkbox"
                                    checked={!exclude.includes(item.source)}
                                    onChange={(e) => {
                                      setExclude(
                                        e.target.checked
                                          ? exclude.filter(
                                              (name) => name !== item.source,
                                            )
                                          : [...exclude, item.source],
                                      );
                                      setNotice(undefined);
                                      setDirty(true);
                                    }}
                                  />
                                  <Change
                                    item={item}
                                    hideTarget={
                                      dirty || exclude.includes(item.source)
                                    }
                                  />
                                </label>
                              </li>
                            ))}
                          </ul>
                        </>
                      )}
                    </fieldset>
                  );
                })}
              </>
            )}
            {view.batches.length > 0 && (
              <section>
                <h3 className="pb-2 font-semibold">{t(m.history)}</h3>
                {view.batches.map((batch) => (
                  <Batch
                    key={batch.id}
                    batch={batch}
                    disabled={!!pending}
                    act={(action) =>
                      void send({
                        action,
                        batchId: batch.id,
                        token: view.token,
                      })
                    }
                  />
                ))}
                <div className="flex flex-wrap gap-2">
                  {view.page > 0 && (
                    <Button
                      disabled={!!pending}
                      onClick={() =>
                        void send({
                          action: "history",
                          token: view.token,
                          page: view.page - 1,
                        })
                      }
                    >
                      {t(m.previous)}
                    </Button>
                  )}
                  {view.more && (
                    <Button
                      disabled={!!pending}
                      onClick={() =>
                        void send({
                          action: "history",
                          token: view.token,
                          page: view.page + 1,
                        })
                      }
                    >
                      {t(m.next)}
                    </Button>
                  )}
                </div>
              </section>
            )}
          </>
        )}
      </div>
    </ModalDialog>
  );
}
