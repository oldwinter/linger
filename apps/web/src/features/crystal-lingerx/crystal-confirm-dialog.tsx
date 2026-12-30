// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.

import { useState } from "react";
import {
  CHECKLIST_SPECS,
  materialTag,
  validateChecklist,
  type Bundle,
  type Checklist,
  type CrystalApi,
  type CrystalType,
  type Detail,
  type FieldName,
} from "@linger/service-kit/crystal-lingerx";
import { Button } from "@/components/ui/button";
import { useT } from "@/i18n/use-translation";
import { crystalMessages as m } from "./crystal.messages";

export interface CrystalDraft {
  type: CrystalType;
  fields?: Checklist;
  note: string;
}

export function CrystalConfirmDialog({
  client,
  detail,
  bundles,
  select,
  refresh,
  removed,
  onDraft,
  initialNote = "",
}: {
  client: CrystalApi;
  detail: Detail;
  bundles: Bundle[];
  select: (id: string) => void;
  refresh: () => Promise<void>;
  removed: () => void;
  onDraft?: (draft?: CrystalDraft) => void;
  initialNote?: string | undefined;
}) {
  const t = useT();
  const [c, set] = useState(detail);
  const [busy, working] = useState(false);
  const [notice, notify] = useState<
    "error" | "offline" | "saved" | "confirmed" | "resolve" | null
  >(null);
  const [note, write] = useState(initialNote);
  const [deleting, ask] = useState(false);
  const [expanded, expand] = useState(false);
  const { id, type, fields, materials } = c;
  const formal = c.stage === "formal";
  const names = CHECKLIST_SPECS[type];
  const tags = new Set(materials.map(materialTag));
  const check = validateChecklist(c, tags);
  const done =
    names.length - new Set([...check.missing, ...check.conflicting]).size;
  const recent = materials.slice().reverse();
  const label = (index: number) =>
    t(recent[index]?.kind === "note" ? m.noteLabel : m.turnLabel, {
      n: String(index + 1),
    });
  async function run(action: () => Promise<void>) {
    if (busy) return;
    notify(null);
    working(true);
    try {
      await action();
    } catch {
      notify("error");
    } finally {
      working(false);
    }
  }
  async function save() {
    await client.editChecklist({ id, fields });
    onDraft?.(note ? { type, note } : undefined);
  }
  async function update(action: () => Promise<unknown>) {
    await save();
    await action();
    set(await client.get({ id }));
    await refresh();
  }
  function stageFields(next: Checklist) {
    onDraft?.({ type, fields: next, note });
    set({ ...c, fields: next });
  }
  function modify(name: FieldName, patch: Checklist[FieldName]) {
    stageFields({ ...fields, [name]: patch });
    notify(null);
  }
  return (
    <fieldset
      disabled={busy}
      className="min-w-0 space-y-3"
      aria-label={t(m.check)}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <span className="text-xs text-muted-foreground">
            {t(formal ? m.formal : m.check)}
          </span>
          <h3 className="truncate text-lg font-semibold">{c.name}</h3>
        </div>
        {!formal && (
          <Button
            size="compact"
            disabled={!materials.length}
            onClick={() =>
              void run(async () => {
                await save();
                const result = await client.prefill({ id });
                const next = { ...fields };
                for (const key of names) {
                  const candidate = result.fields[key];
                  if (
                    candidate &&
                    !fields[key]?.value.trim() &&
                    candidate.sources.length &&
                    candidate.sources.every((s) => tags.has(s))
                  )
                    next[key] = candidate;
                }
                stageFields(next);
                if (result.offline) notify("offline");
              })
            }
          >
            {t(m.prefill)}
          </Button>
        )}
      </div>
      {notice && (
        <p
          role="status"
          className="rounded-lg bg-app-accent-surface p-2 text-xs text-app-accent-text"
        >
          {t(m[notice])}
        </p>
      )}
      {!formal && (
        <div
          className="flex flex-wrap gap-1"
          role="group"
          aria-label={t(m.type)}
        >
          {(Object.keys(CHECKLIST_SPECS) as CrystalType[]).map((k) => (
            <Button
              key={k}
              aria-pressed={type === k}
              tone={k === type ? "primary" : "ghost"}
              size="compact"
              onClick={() =>
                void run(() => update(() => client.setType({ id, type: k })))
              }
            >
              {t(m[k])}
            </Button>
          ))}
        </div>
      )}
      {!formal && (
        <div>
          <div className="mb-1 flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>
              {t(m.progress, {
                done: String(done),
                total: String(names.length),
              })}
            </span>
            {check.ready && (
              <span className="text-app-success">{t(m.ready)}</span>
            )}
          </div>
          <div
            className="h-1 overflow-hidden rounded-full bg-muted"
            role="progressbar"
            aria-label={t(m.check)}
            aria-valuemin={0}
            aria-valuemax={names.length}
            aria-valuenow={done}
          >
            <div
              className="h-full rounded-full bg-app-success"
              style={{ width: (100 * done) / names.length + "%" }}
            />
          </div>
        </div>
      )}
      <details open={!materials.length || undefined}>
        <summary className="cursor-pointer text-xs font-medium">
          {t(m.materials)} ({materials.length})
        </summary>
        {!materials.length && (
          <p className="my-2 text-xs text-muted-foreground">
            {t(m.noMaterials)}
          </p>
        )}
        <div className="max-h-40 space-y-2 overflow-y-auto">
          {recent.map((r, i) => (
            <div
              className="flex items-center gap-2 py-1 text-xs"
              key={materialTag(r)}
            >
              <span className="shrink-0 text-muted-foreground">{label(i)}</span>
              <span className="min-w-0 flex-1 break-words">
                {r.excerpt || t(m.unnamed)}
              </span>
              {!formal && (
                <Button
                  size="compact"
                  tone="ghost"
                  onClick={() =>
                    void run(() =>
                      update(() =>
                        client.removeMaterial({ id, tag: materialTag(r) }),
                      ),
                    )
                  }
                >
                  {t(m.remove)}
                </Button>
              )}
            </div>
          ))}
        </div>
        {!formal && (
          <div className="my-2 flex gap-2">
            <input
              className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 text-sm"
              value={note}
              aria-label={t(m.note)}
              placeholder={t(m.note)}
              maxLength={800}
              onChange={(e) => {
                const value = e.target.value;
                write(value);
                onDraft?.({ type, fields, note: value });
              }}
            />
            <Button
              size="compact"
              disabled={!note.trim()}
              onClick={() =>
                void run(async () => {
                  await update(() => client.addMaterial({ id, note }));
                  write("");
                  onDraft?.();
                })
              }
            >
              {t(m.add)}
            </Button>
          </div>
        )}
        {!formal &&
          bundles.map((b) => (
            <Button
              key={b.id}
              size="compact"
              onClick={() =>
                void run(() =>
                  update(() => client.addMaterial({ id, bundleId: b.id })),
                )
              }
            >
              {t(m.bundleName, { n: String(b.messageIds.length) })}
            </Button>
          ))}
      </details>
      {!formal && materials.length > 0 && (
        <p className="text-xs text-muted-foreground">
          {t(m.choose)}{" "}
          {materials.length > 3 && (
            <button
              type="button"
              className="underline"
              onClick={() => expand(!expanded)}
            >
              {t(expanded ? m.back : m.materials)} ({materials.length})
            </button>
          )}
        </p>
      )}
      {names.map((name) => {
        const f = fields[name] ?? { value: "", sources: [] };
        return (
          <div key={name} className="min-w-0 space-y-1">
            <div className="flex items-center gap-3">
              <label
                className="w-20 shrink-0 text-xs font-medium"
                htmlFor={"crystal-" + name}
              >
                {t(m[name])}
              </label>
              {formal ? (
                <span className="min-w-0 break-words text-sm">{f.value}</span>
              ) : (
                <input
                  id={"crystal-" + name}
                  className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1 text-sm"
                  value={f.value}
                  maxLength={800}
                  onChange={(e) =>
                    modify(name, { ...f, value: e.target.value })
                  }
                />
              )}
            </div>
            {!formal && (
              <div className="flex flex-wrap items-center gap-1">
                {recent.map((r, i) => {
                  const tag = materialTag(r),
                    linked = f.sources.includes(tag);
                  if (!expanded && i >= 3 && !linked) return null;
                  return (
                    <button
                      type="button"
                      key={tag}
                      title={r.excerpt || t(m.unnamed)}
                      aria-pressed={linked}
                      className={
                        "max-w-full truncate rounded-full px-2 py-0.5 text-xs " +
                        (linked
                          ? "bg-app-status-success-surface text-app-success"
                          : "bg-muted text-muted-foreground")
                      }
                      onClick={() =>
                        modify(name, {
                          ...f,
                          sources: linked
                            ? f.sources.filter((s) => s !== tag)
                            : [...f.sources, tag],
                        })
                      }
                    >
                      {label(i)}
                    </button>
                  );
                })}
                <label className="ml-auto flex items-center gap-1 text-xs text-muted-foreground">
                  <input
                    type="checkbox"
                    checked={f.conflict ?? false}
                    onChange={(e) =>
                      modify(name, { ...f, conflict: e.target.checked })
                    }
                  />
                  {t(m.conflict)}
                </label>
              </div>
            )}
          </div>
        );
      })}
      {!formal && (
        <div className="flex flex-wrap justify-end gap-2 border-t border-border pt-3">
          <Button
            size="compact"
            onClick={() =>
              void run(async () => {
                await save();
                await refresh();
                notify("saved");
              })
            }
          >
            {t(m.keep)}
          </Button>
          <Button
            size="compact"
            tone="primary"
            disabled={!check.ready}
            onClick={() =>
              void run(async () => {
                await save();
                if (!(await client.validate({ id })).ready) {
                  notify("resolve");
                  return;
                }
                const result = await client.confirm({ id });
                onDraft?.();
                set({ ...c, ...result });
                notify("confirmed");
                await refresh();
              })
            }
          >
            {t(m.confirm)}
          </Button>
        </div>
      )}
      {c.related.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>{t(m.linked)}</span>
          {c.related.map((r) => (
            <button
              className="underline"
              key={r.id}
              type="button"
              onClick={() => select(r.id)}
            >
              {t(m.shared, { name: r.name, count: String(r.shared) })}
            </button>
          ))}
        </div>
      )}
      {deleting ? (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span>{t(m.askRemove)}</span>
          <Button size="compact" onClick={() => ask(false)}>
            {t(m.back)}
          </Button>
          <Button
            size="compact"
            tone="danger"
            onClick={() =>
              void run(async () => {
                await client.cancel({ id });
                onDraft?.();
                removed();
                await refresh();
              })
            }
          >
            {t(m.yesRemove)}
          </Button>
        </div>
      ) : (
        <button
          type="button"
          className="text-xs text-muted-foreground hover:underline"
          onClick={() => ask(true)}
        >
          {t(formal ? m.removeObject : m.cancel)}
        </button>
      )}
    </fieldset>
  );
}
