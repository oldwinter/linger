import { useState } from "react";
import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { useT } from "@/i18n/use-translation";
import { inputClass } from "./column-editor";
import { tableMessages as m } from "./document-table.messages";
import {
  accepts,
  fieldLabel,
  selectedValue,
  type Cell,
  type Evidence,
  type Field,
  type SourceLine,
} from "./extraction";
import { location } from "./export";

const pageSize = 6;

export function CellReview({
  cell,
  field,
  file,
  lines,
  onApply,
  onClose,
}: {
  cell: Cell;
  field: Field;
  file: string;
  lines: SourceLine[];
  onApply: (correction?: Evidence) => void;
  onClose: () => void;
}) {
  const t = useT();
  const initial = selectedValue(cell);
  const [value, setValue] = useState(initial?.value ?? "");
  const [source, setSource] = useState(initial?.source);
  const [browse, setBrowse] = useState(!cell.matches.length);
  const [query, setQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const valid = accepts(field.type, value);
  const filter = query.trim().toLowerCase();
  const sources = browse
    ? lines.filter(
        (line) => !filter || line.text.toLowerCase().includes(filter),
      )
    : cell.matches.map((match) => match.source);
  const matches = new Map(
    cell.matches.map((match) => [match.source, match.value]),
  );

  return (
    <ModalDialog
      size="lg"
      title={t(m.review)}
      onClose={onClose}
      footer={
        <div className="flex flex-wrap gap-2">
          {cell.correction && (
            <Button data-voice-risk="never" onClick={() => onApply()}>
              {t(m.restore)}
            </Button>
          )}
          <Button
            tone="primary"
            data-voice-risk="never"
            disabled={
              !source ||
              !valid ||
              (source === initial?.source && value.trim() === initial?.value)
            }
            onClick={() => source && onApply({ source, value: value.trim() })}
          >
            {t(m.apply)}
          </Button>
        </div>
      }
    >
      <div className="space-y-3 px-5 py-4 text-sm">
        <div className="flex flex-wrap items-baseline gap-2">
          <h3 className="font-medium wrap-anywhere">{fieldLabel(field)}</h3>
          <span className="text-muted-foreground wrap-anywhere">{file}</span>
          <span className="text-xs font-medium">{t(m[cell.state])}</span>
        </div>
        {!cell.matches.length && (
          <p className="text-muted-foreground">{t(m.noMatch)}</p>
        )}
        {source ? (
          <blockquote className="rounded-lg bg-secondary p-3">
            <p className="mb-1 text-xs text-muted-foreground">
              {t(m.selection, { location: location(t, source) })}
            </p>
            <p className="max-h-28 overflow-auto whitespace-pre-wrap wrap-anywhere">
              {source.text}
            </p>
          </blockquote>
        ) : (
          <p className="text-xs text-muted-foreground">{t(m.chooseSource)}</p>
        )}
        <label className="flex flex-col gap-1 text-xs font-medium">
          {t(m.value, { type: t(m[field.type]) })}
          <input
            value={value}
            className={inputClass}
            maxLength={8192}
            onChange={(event) => setValue(event.target.value)}
            aria-invalid={!!value && !valid}
          />
        </label>
        {value && !valid && (
          <p className="text-xs text-destructive" role="alert">
            {t(m.invalidValue)}
          </p>
        )}
        <section aria-label={t(m.source)} className="space-y-2">
          <div className="flex flex-wrap gap-1">
            {[false, true].map((all) => (
              <Button
                key={String(all)}
                size="compact"
                tone={browse === all ? "subtle" : "ghost"}
                disabled={!all && !cell.matches.length}
                aria-pressed={browse === all}
                onClick={() => {
                  setBrowse(all);
                  setOffset(0);
                }}
              >
                {t(all ? m.browse : m.matches)}
              </Button>
            ))}
          </div>
          {browse && (
            <input
              className={inputClass + " w-full"}
              type="search"
              aria-label={t(m.search)}
              placeholder={t(m.search)}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setOffset(0);
              }}
            />
          )}
          {!sources.length && <p role="status">{t(m.noResults)}</p>}
          <div className="divide-y divide-border">
            {sources.slice(offset, offset + pageSize).map((line, i) => (
              <button
                type="button"
                key={offset + i}
                aria-label={location(t, line)}
                data-voice-risk="never"
                className="flex w-full flex-col gap-1 rounded-sm px-2 py-2 text-left hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring aria-pressed:bg-secondary"
                aria-pressed={line === source}
                onClick={() => {
                  setSource(line);
                  const candidate = matches.get(line);
                  if (candidate !== undefined) setValue(candidate);
                }}
              >
                <span className="text-xs text-muted-foreground">
                  {location(t, line)}
                </span>
                <span className="line-clamp-3 whitespace-pre-wrap wrap-anywhere">
                  {line.text}
                </span>
              </button>
            ))}
          </div>
          {sources.length > pageSize && (
            <div className="flex flex-wrap justify-between gap-2">
              <Button
                size="compact"
                disabled={!offset}
                onClick={() => setOffset(offset - pageSize)}
              >
                {t(m.previous)}
              </Button>
              <Button
                size="compact"
                disabled={offset + pageSize >= sources.length}
                onClick={() => setOffset(offset + pageSize)}
              >
                {t(m.next)}
              </Button>
            </div>
          )}
        </section>
      </div>
    </ModalDialog>
  );
}
