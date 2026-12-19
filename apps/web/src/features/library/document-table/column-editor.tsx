import { Cancel01Icon, PlusSignIcon } from "@hugeicons/core-free-icons";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { useT } from "@/i18n/use-translation";
import { tableMessages as m } from "./document-table.messages";
import { type Field, fieldTypes, maxFields, validFields } from "./extraction";
import {
  readTemplates,
  subscribeTemplates,
  writeTemplates,
  type Template,
} from "./templates";

export const inputClass =
  "min-w-0 rounded-lg border border-border bg-card px-3 py-2 text-sm text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

interface Props {
  storageKey: string;
  fields: Field[];
  onChange: (fields: Field[]) => void;
}

function Templates({ storageKey, fields, onChange }: Props) {
  const t = useT();
  const [name, setName] = useState("");
  const [saved, setSaved] = useState(() => readTemplates(storageKey));
  const [error, setError] = useState(false);
  useEffect(
    () => subscribeTemplates(() => setSaved(readTemplates(storageKey))),
    [storageKey],
  );
  const duplicate = saved.some((item) => item.name === name.trim());

  function write(next: Template[]) {
    const success = writeTemplates(storageKey, next);
    setError(!success);
    if (success) setName("");
  }

  return (
    <details className="text-sm">
      <summary className="cursor-pointer font-medium">{t(m.templates)}</summary>
      <p className="my-2 text-xs text-muted-foreground">{t(m.templateHint)}</p>
      <div className="flex flex-wrap items-center gap-2">
        <input
          aria-label={t(m.templateName)}
          placeholder={t(m.templateName)}
          maxLength={60}
          className={inputClass + " flex-1"}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
        <Button
          data-voice-risk="never"
          disabled={!validFields(fields) || !name.trim() || duplicate}
          onClick={() => write([...saved, { name: name.trim(), fields }])}
        >
          {t(m.saveTemplate)}
        </Button>
      </div>
      {duplicate && (
        <p className="mt-2 text-xs" role="status">
          {t(m.duplicate)}
        </p>
      )}
      {error && (
        <p className="mt-2 text-xs text-destructive" role="alert">
          {t(m.failedSave)}
        </p>
      )}
      {saved.map((item, i) => (
        <div key={i} className="mt-2 flex items-center gap-1">
          <span className="min-w-0 flex-1 truncate">{item.name}</span>
          <Button
            size="compact"
            data-voice-risk="never"
            onClick={() => onChange(item.fields)}
          >
            {t(m.useTemplate)}
          </Button>
          <Button
            size="compactIcon"
            tone="ghost"
            data-voice-risk="never"
            aria-label={t(m.deleteTemplate, { index: i + 1 })}
            onClick={() => write(saved.filter((_, index) => index !== i))}
          >
            <Icon icon={Cancel01Icon} size={14} />
          </Button>
        </div>
      ))}
    </details>
  );
}

export function ColumnEditor(props: Props) {
  const t = useT();
  const { fields, onChange } = props;
  function change(index: number, patch: Partial<Field>) {
    onChange(
      fields.map((field, i) => (i === index ? { ...field, ...patch } : field)),
    );
  }
  return (
    <section className="min-w-0 space-y-3">
      <h3 className="font-medium">{t(m.columns)}</h3>
      <p className="text-xs leading-relaxed text-muted-foreground">
        {t(m.hint)}
      </p>
      {fields.map((field, i) => (
        <div key={i} className="flex items-center gap-2">
          <input
            className={inputClass + " flex-1"}
            aria-label={t(m.label, { index: i + 1 })}
            maxLength={80}
            value={field.name}
            onChange={(event) => change(i, { name: event.target.value })}
          />
          <div className="w-24 shrink-0 sm:w-32">
            <Select
              aria-label={t(m.fieldType, { index: i + 1 })}
              value={field.type}
              onValueChange={(value) =>
                change(i, { type: value as Field["type"] })
              }
            >
              {fieldTypes.map((type) => (
                <SelectItem key={type} value={type}>
                  {t(m[type])}
                </SelectItem>
              ))}
            </Select>
          </div>
          <Button
            size="compactIcon"
            tone="ghost"
            disabled={fields.length === 1}
            aria-label={t(m.removeColumn, { index: i + 1 })}
            data-voice-risk="never"
            onClick={() => onChange(fields.filter((_, j) => j !== i))}
          >
            <Icon icon={Cancel01Icon} size={16} />
          </Button>
        </div>
      ))}
      {!validFields(fields) && (
        <p className="text-xs text-destructive" role="status">
          {t(m.invalidFields)}
        </p>
      )}
      <Button
        size="compact"
        disabled={fields.length >= maxFields}
        onClick={() => onChange([...fields, { name: "", type: "text" }])}
      >
        <Icon icon={PlusSignIcon} size={14} />
        {t(m.addColumn)}
      </Button>
      <Templates {...props} />
    </section>
  );
}
