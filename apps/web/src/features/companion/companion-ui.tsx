import "@/app/library-surface.css";
import { Alert02Icon } from "@hugeicons/core-free-icons";
import type { ReactNode } from "react";

import { Icon } from "@/components/ui/icon";
import {
  handleRovingKeyDown,
  resolveRovingTabStopIndex,
} from "@/components/ui/roving-focus";
import {
  SettingRow,
  SettingsCard,
  SettingsSection,
  SettingsStatusBadge,
} from "@/features/settings/settings-ui";
import { cn } from "@/lib/cn";
import { normalizeSecretFindings } from "@/lib/garden-payload-guards";

import type { CompanionSecretBlockedResponse } from "./companion-queries";

export {
  SettingRow as CompanionRow,
  SettingsCard as CompanionCard,
  SettingsSection as CompanionSection,
  SettingsStatusBadge as CompanionStatusBadge,
};

export function CompanionSecretBlockedCard({
  blocked,
  summary,
  title,
}: {
  blocked: CompanionSecretBlockedResponse;
  summary: string;
  title: string;
}) {
  const findings = normalizeSecretFindings(blocked?.findings);
  return (
    <div
      className={cn(
        "rounded-lg border p-3 text-xs",
        "border-[var(--app-status-danger-border)]",
        "bg-[var(--app-status-danger-surface)]",
        "text-[var(--app-status-danger-text)]",
      )}
      role="alert"
    >
      <div className="flex items-start gap-2">
        <Icon className="mt-0.5 shrink-0" icon={Alert02Icon} size={15} />
        <div className="min-w-0 flex-1 space-y-1.5">
          <p className="font-semibold">{title}</p>
          <p className="opacity-90">{summary}</p>
          {findings.length > 0 ? (
            <ul className="space-y-1">
              {findings.map((finding, index) => (
                <li
                  className={cn(
                    "flex flex-wrap items-center justify-between gap-2",
                    "rounded-md border border-border bg-card",
                    "px-2.5 py-1.5 font-mono text-[11px] text-foreground",
                  )}
                  key={`${finding.file}:${finding.line}:${finding.column}:${finding.rule}:${index}`}
                >
                  <span className="[overflow-wrap:anywhere]">
                    {finding.masked_location}
                  </span>
                  <span className="text-muted-foreground">
                    {finding.severity} &middot; {finding.rule}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export function CompanionSwitchRow({
  checked,
  description,
  disabled,
  footer,
  icon,
  label,
  onChange,
}: {
  checked: boolean;
  description: ReactNode;
  disabled: boolean;
  footer?: ReactNode;
  icon: ReactNode;
  label: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <div className="px-4 py-3">
      <label
        className={cn(
          "flex min-h-8 w-full items-center justify-between gap-4",
          disabled ? "cursor-default" : "cursor-pointer",
        )}
      >
        <span className="flex min-w-0 flex-1 items-center gap-3">
          <span
            className={cn(
              "flex size-8 shrink-0 items-center justify-center",
              "text-foreground/70",
            )}
          >
            {icon}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-medium text-foreground">
              {label}
            </span>
            <span className="mt-0.5 block text-xs text-muted-foreground">
              {description}
            </span>
          </span>
        </span>
        <input
          aria-checked={checked}
          aria-label={label}
          checked={checked}
          className="agent-connector-switch"
          disabled={disabled}
          onChange={(event) => onChange(event.target.checked)}
          role="switch"
          type="checkbox"
        />
      </label>
      {footer}
    </div>
  );
}

export function CompanionMetaRow({ children }: { children: ReactNode }) {
  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-2",
        "text-xs text-muted-foreground",
      )}
    >
      {children}
    </div>
  );
}

export function CompanionWarningCallout({ children }: { children: ReactNode }) {
  return (
    <div
      className={cn(
        "rounded-lg border px-3 py-2 text-xs",
        "border-[var(--app-status-warning-border)]",
        "bg-[var(--app-status-warning-surface)]",
        "text-[var(--app-status-warning-text)]",
      )}
      role="status"
    >
      {children}
    </div>
  );
}

export function CompanionSegmentedTabs<T extends string>({
  ariaLabel,
  disabled = false,
  items,
  onChange,
  value,
}: {
  ariaLabel: string;
  disabled?: boolean;
  items: readonly {
    readonly disabled?: boolean;
    readonly id: T;
    readonly label: string;
  }[];
  onChange: (next: T) => void;
  value: T;
}) {
  const isItemDisabled = (item: { readonly disabled?: boolean }) =>
    disabled || Boolean(item.disabled);
  const selectedIndex = items.findIndex((item) => item.id === value);
  const tabStopIndex = resolveRovingTabStopIndex(
    items,
    selectedIndex,
    isItemDisabled,
  );

  return (
    <div
      aria-label={ariaLabel}
      className={cn(
        "inline-flex w-fit items-center gap-1 rounded-xl border",
        "border-border bg-muted/40 p-1",
      )}
      role="tablist"
    >
      {items.map((item, index) => {
        const selected = value === item.id;
        const itemDisabled = isItemDisabled(item);
        return (
          <button
            aria-selected={selected}
            className={
              selected
                ? "rounded-lg bg-background px-3 py-1.5 text-xs font-medium text-foreground shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                : "rounded-lg px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            }
            disabled={itemDisabled}
            key={item.id}
            onClick={() => {
              if (itemDisabled) return;
              onChange(item.id);
            }}
            onKeyDown={(event) => {
              handleRovingKeyDown(event, {
                containerSelector: '[role="tablist"]',
                currentIndex: index,
                isDisabled: isItemDisabled,
                itemSelector: '[role="tab"]',
                items,
                onSelect: (nextItem) => onChange(nextItem.id),
              });
            }}
            role="tab"
            tabIndex={index === tabStopIndex ? 0 : -1}
            type="button"
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );
}
