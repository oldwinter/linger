import { ArrowDown01Icon } from "@hugeicons/core-free-icons";
import { lazy, Suspense, useId, useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { SelectItem, type SelectItemProps } from "@/components/ui/select";
import { useT } from "@/i18n/use-translation";

import { agentRuntimeMessages as m } from "./agent-runtime.messages";
import type { ModelDetailMetadata } from "./model-picker-ux-lingerx/model-detail-metadata";
import { SettingSelect } from "./runtime-setting-rows";

const ChatModelPopup = lazy(() => import("./chat-model-popup"));

export interface ModelChoice extends SelectItemProps {
  detail?: ModelDetailMetadata;
  name: string;
  label: string;
}

interface Props {
  defaultModelName?: string;
  defaultModelValue?: string;
  disabled: boolean;
  scope?: string[];
  options: ModelChoice[];
  onValueChange: (value: string) => void;
  unavailableLabel?: string;
  value: string;
}

export function ModelSettingSelect({
  defaultModelName,
  defaultModelValue,
  scope,
  unavailableLabel,
  options,
  value,
  disabled,
  onValueChange,
}: Props) {
  const t = useT();
  const choices = unavailableLabel
    ? [
        {
          children: unavailableLabel,
          disabled: true,
          name: unavailableLabel,
          label: unavailableLabel,
          value,
        },
        ...options,
      ]
    : options;
  if (!scope) {
    return (
      <SettingSelect
        aria-label={t(m.modelLabel)}
        disabled={disabled}
        label={t(m.model)}
        onValueChange={onValueChange}
        placeholder={t(m.noModels)}
        popupClassName="runtime-model-select-popup"
        value={value}
      >
        {choices.map((choice) => (
          <SelectItem key={choice.value} {...choice} />
        ))}
      </SettingSelect>
    );
  }
  return (
    <ChatModelSelect
      key={JSON.stringify(scope)}
      defaultModelName={defaultModelName}
      defaultModelValue={defaultModelValue}
      scope={scope}
      options={choices}
      value={value}
      disabled={disabled || !choices.length}
      onValueChange={onValueChange}
    />
  );
}

function ChatModelSelect({
  defaultModelName,
  defaultModelValue,
  scope,
  options,
  value,
  disabled,
  onValueChange,
}: Props & { scope: string[] }) {
  const t = useT();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const id = useId();
  const [open, setOpen] = useState(false);
  const current = options.find((item) => item.value === value);
  if (open && disabled) setOpen(false);
  function close(restore = false) {
    setOpen(false);
    if (restore) triggerRef.current?.focus();
  }
  return (
    <div className="flex items-center gap-3 py-1">
      <span className="w-28 shrink-0 whitespace-nowrap pl-2.5 text-sm text-muted-foreground">
        {t(m.model)}
      </span>
      <button
        aria-controls={open ? id : undefined}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={t(m.modelLabel)}
        className="ui-field-control flex min-w-0 flex-1 items-center justify-between gap-2 border-border bg-muted/45 px-3 text-left text-sm text-foreground outline-none enabled:hover:border-border-hover enabled:hover:bg-muted/80 focus-visible:border-foreground/70 aria-expanded:border-foreground/70 aria-expanded:bg-muted/80 disabled:cursor-not-allowed disabled:opacity-50"
        disabled={disabled}
        onClick={() => setOpen(!open)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            setOpen(true);
          } else if (open && event.key === "Escape") {
            event.preventDefault();
            close(true);
          }
        }}
        ref={triggerRef}
        role="combobox"
        type="button"
        value={value}
      >
        <span className="min-w-0 flex-1 truncate">
          {current?.triggerLabel ?? current?.children ?? t(m.noModels)}
        </span>
        <Icon
          icon={ArrowDown01Icon}
          size={14}
          className={
            open
              ? "shrink-0 rotate-180 text-muted-foreground"
              : "shrink-0 text-muted-foreground"
          }
        />
      </button>
      {open ? (
        <Suspense fallback={null}>
          <ChatModelPopup
            defaultModelName={defaultModelName}
            defaultModelValue={defaultModelValue}
            id={id}
            scope={scope}
            options={options}
            value={value}
            triggerRef={triggerRef}
            onClose={close}
            onChoose={(next) => {
              if (next !== value) onValueChange(next);
              close(true);
            }}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
