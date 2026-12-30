// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.

import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import type {
  CrystalApi,
  Detail,
  Overview,
} from "@linger/service-kit/crystal-lingerx";
import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { useT } from "@/i18n/use-translation";
import { CrystalSeedSlotsBar } from "./crystal-seed-slots-bar";
import {
  CrystalConfirmDialog,
  type CrystalDraft,
} from "./crystal-confirm-dialog";
import { crystalMessages as m } from "./crystal.messages";

export function CrystalOverviewDrawer({
  client,
  onClose,
  budget,
}: {
  client: CrystalApi;
  onClose: () => void;
  budget?: ReactNode;
}) {
  const t = useT();
  const [data, set] = useState<Overview>();
  const [detail, show] = useState<Detail & { restoredNote?: string }>();
  const [error, fail] = useState<"full" | "duplicate" | "error" | null>(null);
  const [busy, pending] = useState(false);
  const sequence = useRef(0);
  const drafts = useRef(new Map<string, CrystalDraft>());
  const refresh = useCallback(async () => {
    set(await client.overview());
  }, [client]);
  useEffect(() => {
    void refresh().catch(() => fail("error"));
  }, [refresh]);
  async function run(action: () => Promise<unknown>) {
    if (busy) return;
    pending(true);
    fail(null);
    try {
      await action();
      await refresh();
    } catch (e) {
      const code = e instanceof Error ? e.message : "";
      fail(
        code === "slots_full"
          ? "full"
          : code === "duplicate_name"
            ? "duplicate"
            : "error",
      );
    } finally {
      pending(false);
    }
  }
  function select(id: string) {
    const token = ++sequence.current;
    void client
      .get({ id })
      .then((c) => {
        if (token !== sequence.current) return;
        const draft = drafts.current.get(id);
        show(
          c.stage === "candidate" && draft?.type === c.type
            ? {
                ...c,
                fields: draft.fields ?? c.fields,
                restoredNote: draft.note,
              }
            : c,
        );
      })
      .catch(() => fail("error"));
  }
  const nuclei =
    data?.crystals.filter(
      (c) => c.origin === "nucleus" && c.stage === "candidate",
    ) ?? [];
  const formal = data?.crystals.filter((c) => c.stage === "formal") ?? [];
  return (
    <ModalDialog title={t(m.title)} size="xl" onClose={onClose} trapFocus>
      {error && (
        <p role="alert" className="mb-3 text-sm">
          {t(m[error])}
        </p>
      )}
      {data && (
        <div className="grid min-w-0 gap-6 px-4 pb-4 md:grid-cols-2">
          <fieldset
            disabled={busy}
            className={"min-w-0 space-y-4 " + (detail ? "hidden md:block" : "")}
          >
            <CrystalSeedSlotsBar
              all={data.crystals}
              client={client}
              select={select}
              run={(action) => void run(action)}
            />
            <div className="space-y-2 border-t border-border pt-3">
              <h3 className="text-sm font-semibold">{t(m.drafts)}</h3>
              {data.contourCount > 0 && (
                <span className="inline-flex max-w-full rounded-full bg-app-accent-surface px-3 py-1 text-xs text-app-accent-text">
                  {t(m.anonymous, { count: String(data.contourCount) })}
                </span>
              )}
              {!nuclei.length && (
                <p className="text-xs text-muted-foreground">{t(m.none)}</p>
              )}
              {nuclei.map((c) => (
                <div
                  key={c.id}
                  className={
                    "flex items-center gap-2 rounded-xl border p-3 " +
                    (c.id === detail?.id
                      ? "border-app-accent-border bg-app-accent-surface"
                      : "border-border")
                  }
                >
                  <button
                    type="button"
                    className="min-w-0 flex-1 text-left"
                    onClick={() => select(c.id)}
                  >
                    <span className="flex flex-wrap items-center gap-2">
                      <strong className="truncate text-sm">{c.name}</strong>
                      <span className="text-xs text-muted-foreground">
                        {t(m.dispersion, {
                          turns: String(c.turns),
                          days: String(c.days),
                        })}
                      </span>
                    </span>
                    {c.preview && (
                      <span className="mt-1 block truncate text-xs text-muted-foreground">
                        {c.preview}
                      </span>
                    )}
                    {c.ready && (
                      <span className="text-xs text-app-success">
                        {t(m.ready)}
                      </span>
                    )}
                  </button>
                  <Button
                    size="compact"
                    tone="ghost"
                    onClick={() =>
                      void run(() =>
                        client.setDormant({ id: c.id, dormant: !c.dormant }),
                      )
                    }
                  >
                    {t(c.dormant ? m.wake : m.sleep)}
                  </Button>
                </div>
              ))}
            </div>
            <div className="space-y-2">
              <h3 className="text-sm font-semibold">{t(m.formalList)}</h3>
              <div className="flex flex-wrap gap-2">
                {formal.map((c) => (
                  <Button
                    className="max-w-full"
                    key={c.id}
                    size="compact"
                    onClick={() => select(c.id)}
                  >
                    <span className="truncate">@{c.name}</span>
                  </Button>
                ))}
              </div>
            </div>
            {budget}
          </fieldset>
          <div className={"min-w-0 " + (detail ? "" : "hidden md:block")}>
            {detail ? (
              <>
                <Button
                  className="mb-2 md:hidden"
                  size="compact"
                  onClick={() => show(undefined)}
                >
                  {t(m.back)}
                </Button>
                <CrystalConfirmDialog
                  key={detail.id}
                  client={client}
                  detail={detail}
                  initialNote={detail.restoredNote}
                  onDraft={(draft) => {
                    if (draft) drafts.current.set(detail.id, draft);
                    else drafts.current.delete(detail.id);
                  }}
                  select={select}
                  refresh={refresh}
                  bundles={data.bundles}
                  removed={() => show(undefined)}
                />
              </>
            ) : (
              <p className="rounded-xl bg-app-surface-soft p-5 text-sm text-muted-foreground">
                {t(m.select)}
              </p>
            )}
          </div>
        </div>
      )}
    </ModalDialog>
  );
}
