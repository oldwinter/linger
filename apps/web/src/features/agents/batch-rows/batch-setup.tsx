import { useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Select, SelectItem } from "@/components/ui/select";
import { useT } from "@/i18n/use-translation";

import type { Batch } from "./batch";
import { batchMessages as m } from "./batch-rows.messages";
import { columnToken, maxBytes, parseTable, renderInputs } from "./table";

const field =
  "block w-full min-w-0 rounded-lg border border-border bg-background px-3 py-2 text-sm font-normal text-foreground outline-none placeholder:text-app-placeholder focus:ring-2 focus:ring-ring";

export function BatchSetup({
  draft,
  models,
  revision,
  start,
  disabled,
  refresh,
}: {
  draft?: Batch;
  models: string[];
  revision: number;
  start: (batch: Batch) => void;
  disabled: boolean;
  refresh: () => void;
}) {
  const t = useT();
  const id = useId();
  const file = useRef<HTMLInputElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const [source, setSource] = useState(draft?.source ?? "");
  const [model, setModel] = useState(draft?.model ?? "");
  const [template, setTemplate] = useState(draft?.template ?? "");
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<"tooLarge" | "fileError">();
  const table = parseTable(source);
  const inputs =
    typeof table === "string" ? null : renderInputs(table, template);
  const ready = models.includes(model) && !error && !reading && !disabled;
  const sourceIssue =
    error ?? (source && typeof table === "string" ? table : null);

  async function importFile(selected: File) {
    setSource("");
    setError(undefined);
    if (selected.size > maxBytes) {
      setError("tooLarge");
      return;
    }
    setReading(true);
    try {
      setSource(
        new TextDecoder("utf-8", { fatal: true }).decode(
          await selected.arrayBuffer(),
        ),
      );
    } catch {
      setError("fileError");
    } finally {
      setReading(false);
    }
  }

  function insert(name: string) {
    const el = editor.current;
    if (!el) return;
    if (
      el.value.length -
        (el.selectionEnd - el.selectionStart) +
        columnToken(name).length >
      4000
    )
      return;
    el.setRangeText(
      columnToken(name),
      el.selectionStart,
      el.selectionEnd,
      "end",
    );
    setTemplate(el.value);
    el.focus();
  }

  return (
    <div className="grid min-w-0 gap-4">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <label htmlFor={id} className="font-medium">
          {t(m.model)}
        </label>
        <Select
          aria-label={t(m.model)}
          id={id}
          value={models.includes(model) ? model : ""}
          onValueChange={setModel}
          placeholder={t(m.choose)}
          className={field + " order-last basis-full sm:order-none sm:flex-1"}
        >
          <SelectItem value="">{t(m.choose)}</SelectItem>
          {models.map((name) => (
            <SelectItem key={name} value={name}>
              {name}
            </SelectItem>
          ))}
        </Select>
        <Button size="compact" onClick={refresh}>
          {t(m.refresh)}
        </Button>
      </div>
      {!models.length ? (
        <p role="status" className="text-app-muted">
          {t(m.offline)}
        </p>
      ) : null}
      <div className="grid min-w-0 gap-4 md:grid-cols-2">
        <div className="grid min-w-0 content-start gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor={id + "-source"} className="font-medium">
              {t(m.source)}
            </label>
            <input
              hidden
              ref={file}
              type="file"
              accept=".csv,text/csv"
              aria-label={t(m.file)}
              onChange={(event) => {
                const selected = event.target.files?.[0];
                event.target.value = "";
                if (selected) void importFile(selected);
              }}
            />
            <Button
              size="compact"
              disabled={reading}
              onClick={() => file.current?.click()}
            >
              {t(m.file)}
            </Button>
          </div>
          <textarea
            id={id + "-source"}
            rows={5}
            value={source}
            disabled={reading}
            className={field + " resize-y"}
            placeholder={t(m.example)}
            onChange={(event) => {
              setSource(event.target.value);
              setError(undefined);
            }}
          />
          <p className="text-xs text-app-muted">{t(m.limits)}</p>
          {sourceIssue ? (
            <p role="alert" className="text-app-danger">
              {t(m[sourceIssue])}
            </p>
          ) : null}
        </div>
        <div className="grid min-w-0 content-start gap-2">
          <label
            htmlFor={id + "-template"}
            className="flex min-h-7 items-center font-medium"
          >
            {t(m.template)}
          </label>
          <textarea
            id={id + "-template"}
            ref={editor}
            className={field + " resize-y"}
            value={template}
            maxLength={4000}
            onChange={(event) => setTemplate(event.target.value)}
            rows={5}
            placeholder={t(m.placeholder)}
          />
          {typeof table !== "string" ? (
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <span className="text-app-muted">{t(m.columns)}</span>
              {table.headers.map((name) => (
                <Button
                  key={name}
                  className="max-w-full"
                  tone="subtle"
                  size="compact"
                  onClick={() => insert(name)}
                >
                  <span className="truncate">{name}</span>
                </Button>
              ))}
            </div>
          ) : null}
          {typeof inputs === "string" && template ? (
            <p role="status" className="text-app-danger">
              {t(m[inputs])}
            </p>
          ) : null}
        </div>
      </div>
      {Array.isArray(inputs) ? (
        <section className="grid min-w-0 gap-2">
          <h3 className="font-medium">
            {t(m.preview, { count: inputs.length })}
          </h3>
          <ol className="workspace-scrollbar max-h-40 list-inside list-decimal divide-y divide-border overflow-y-auto rounded-lg border border-border bg-app-surface-soft px-3 text-sm">
            {inputs.map((text, i) => (
              <li
                key={i}
                className="whitespace-pre-wrap py-2 [overflow-wrap:anywhere]"
              >
                {text}
              </li>
            ))}
          </ol>
        </section>
      ) : null}
      <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3">
        <p className="min-w-0 flex-1 basis-64 text-xs text-app-muted">
          {t(m.local)}
        </p>
        <Button
          tone="primary"
          data-voice-risk="never"
          disabled={!ready || !Array.isArray(inputs)}
          onClick={() => {
            if (!ready || !Array.isArray(inputs)) return;
            start({
              id: crypto.randomUUID(),
              model,
              revision,
              source,
              template,
              confirmed: false,
              cancelled: false,
              rows: inputs.map(() => ({ attempts: 0, status: "pending" })),
            });
          }}
        >
          {t(m.sample, {
            count: Array.isArray(inputs) ? Math.min(2, inputs.length) : 2,
          })}
        </Button>
      </footer>
    </div>
  );
}
