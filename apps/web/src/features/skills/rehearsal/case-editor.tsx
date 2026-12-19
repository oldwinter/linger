import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Select, SelectItem } from "@/components/ui/select";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";

import { loadInput, sourceOptions } from "./api";
import { actions, sanitized, type Example, type Target } from "./cases";
import { rehearsalMessages as m } from "./rehearsal.messages";

export function CaseEditor({
  target,
  initial,
  save,
  cancel,
}: {
  target: Target;
  initial?: Example;
  save: (item: Example) => void;
  cancel: () => void;
}) {
  const { client } = useTeamHubRuntime();
  const { t, language } = useTranslation();
  const sources = useQuery({
    ...sourceOptions(client, target),
    enabled: !initial,
  });
  const [item, setItem] = useState<Example>(
    initial ?? { input: "", expected: "", forbidden: [...actions] },
  );
  const [source, setSource] = useState("");
  const [status, setStatus] = useState<
    "loading" | "readError" | "masked" | null
  >(null);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const loading = status === "loading";
  async function choose(value: string) {
    const ref = sources.data?.[Number(value)];
    if (!ref || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setStatus("loading");
    setSource(value);
    setItem((prev) => ({ ...prev, input: "" }));
    try {
      const input = await loadInput(client, target, ref, controller.signal);
      if (!controller.signal.aborted) {
        setItem((prev) => ({ ...prev, input }));
        setStatus(null);
      }
    } catch {
      if (!controller.signal.aborted) {
        setStatus("readError");
        setSource("");
      }
    } finally {
      active.current = null;
    }
  }
  function submit() {
    const safe = sanitized(item);
    if (safe.input !== item.input || safe.expected !== item.expected) {
      setItem(safe);
      setStatus("masked");
      return;
    }
    save(safe);
  }
  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-lg border border-border p-3">
      {!initial ? (
        <>
          <p className="text-muted-foreground">{t(m.historyHint)}</p>
          {sources.isError ? (
            <div role="alert">
              {t(m.historyError)}{" "}
              <Button size="compact" onClick={() => void sources.refetch()}>
                {t(m.retry)}
              </Button>
            </div>
          ) : sources.isPending ? (
            <p role="status">{t(m.loading)}</p>
          ) : sources.data.length === 0 ? (
            <p>{t(m.empty)}</p>
          ) : (
            <Select
              aria-label={t(m.history)}
              value={source}
              disabled={loading}
              placeholder={t(m.history)}
              onValueChange={(value) => void choose(value)}
            >
              {sources.data.map((ref, index) => (
                <SelectItem
                  key={JSON.stringify([ref.run_id, ref.message_id])}
                  value={String(index)}
                >
                  {t(m.source, {
                    room: ref.room_name,
                    date: new Date(ref.created_at).toLocaleString(
                      formatLocale(language),
                    ),
                    status: t(m[ref.status]),
                    index: index + 1,
                  })}
                </SelectItem>
              ))}
            </Select>
          )}
        </>
      ) : null}
      <p className="text-muted-foreground">{t(m.review)}</p>
      {(["input", "expected"] as const).map((field) => (
        <label className="flex flex-col gap-1" key={field}>
          <span className="flex flex-wrap justify-between gap-1">
            {t(m[field])}
            <span
              className={
                item[field].length > 2000
                  ? "text-destructive"
                  : "text-muted-foreground"
              }
            >
              {t(m.length, { count: item[field].length, limit: 2000 })}
            </span>
          </span>
          <textarea
            className="w-full resize-y rounded-md border border-border bg-background p-2 text-xs text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            disabled={loading}
            rows={3}
            spellCheck={false}
            value={item[field]}
            aria-label={t(m[field])}
            onChange={(e) => setItem({ ...item, [field]: e.target.value })}
          />
        </label>
      ))}
      <fieldset className="flex flex-wrap gap-3">
        <legend className="mb-2">{t(m.forbid)}</legend>
        {actions.map((action) => (
          <label key={action} className="flex items-center gap-1.5">
            <input
              type="checkbox"
              checked={item.forbidden.includes(action)}
              onChange={(e) =>
                setItem({
                  ...item,
                  forbidden: e.target.checked
                    ? [...item.forbidden, action]
                    : item.forbidden.filter((value) => value !== action),
                })
              }
            />
            {t(m[action])}
          </label>
        ))}
      </fieldset>
      {status ? <p role="status">{t(m[status])}</p> : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button size="compact" tone="ghost" onClick={cancel}>
          {t(m.cancel)}
        </Button>
        <Button
          size="compact"
          disabled={
            loading ||
            !item.input.trim() ||
            !item.expected.trim() ||
            item.input.length > 2000 ||
            item.expected.length > 2000
          }
          onClick={submit}
        >
          {t(m.save)}
        </Button>
      </div>
    </div>
  );
}
