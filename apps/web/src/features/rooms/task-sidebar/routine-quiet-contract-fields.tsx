import { ShieldCheckIcon } from "@hugeicons/core-free-icons";
import { useId } from "react";

import { Icon } from "@/components/ui/icon";
import {
  EventUpgradeAdvisorCard,
  EventUpgradeRollbackStrip,
} from "@/features/routines/event-upgrade-advisor-card";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubRoutine } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { formatWhen } from "./routine-cadence";
import { routinesMessages as m } from "./routines.messages";

export interface RoutineQuietContractFieldsProps {
  readonly disabled: boolean;
  readonly failLoudOnMissingSource: boolean;
  readonly lastQuietRunAt?: string | null;
  readonly onChangeFailLoud: (next: boolean) => void;
  readonly onChangeQuiet: (next: boolean) => void;
  readonly quietWhenUnchanged: boolean;
}

function ContractToggleRow({
  checked,
  description,
  disabled,
  label,
  onToggle,
  testId,
}: {
  readonly checked: boolean;
  readonly description: string;
  readonly disabled: boolean;
  readonly label: string;
  readonly onToggle: () => void;
  readonly testId: string;
}) {
  const labelId = useId();
  const descId = useId();

  return (
    <div className="flex items-start justify-between gap-3 py-1.5">
      <div className="min-w-0 flex-1">
        <p
          className="text-xs font-medium leading-4 text-foreground"
          id={labelId}
        >
          {label}
        </p>
        <p
          className="mt-0.5 text-[11px] leading-4 text-muted-foreground"
          id={descId}
        >
          {description}
        </p>
      </div>
      <button
        aria-checked={checked}
        aria-describedby={descId}
        aria-labelledby={labelId}
        className="group relative mt-0.5 inline-flex h-6 w-10 shrink-0 cursor-pointer items-center justify-center rounded-full focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50"
        data-testid={testId}
        disabled={disabled}
        onClick={onToggle}
        role="switch"
        type="button"
      >
        <span
          aria-hidden="true"
          className={cn(
            "relative inline-flex h-4 w-7 items-center rounded-full transition-colors duration-150 group-focus-visible:ring-2 group-focus-visible:ring-ring group-focus-visible:ring-offset-2 group-focus-visible:ring-offset-card motion-reduce:transition-none",
            checked ? "bg-primary" : "bg-input",
          )}
        >
          <span
            className={cn(
              "inline-block size-3 rounded-full bg-card shadow-xs transition-transform duration-150 motion-reduce:transition-none",
              checked ? "translate-x-3.5" : "translate-x-0.5",
            )}
          />
        </span>
      </button>
    </div>
  );
}

/**
 * First-class Quiet Automation and Missing-Source guard switches rendered in
 * the main Automation creation and editing form. Both switches default ON.
 */
export function RoutineQuietContractFields({
  disabled,
  failLoudOnMissingSource,
  lastQuietRunAt,
  onChangeFailLoud,
  onChangeQuiet,
  quietWhenUnchanged,
}: RoutineQuietContractFieldsProps) {
  const t = useT();

  return (
    <section
      aria-label={t(m.quietContractTitle)}
      className="rounded-lg border border-border/80 bg-app-surface-soft/50 px-3 py-2.5"
      data-testid="routine-quiet-contract-section"
    >
      <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
        <Icon
          className="text-muted-foreground"
          icon={ShieldCheckIcon}
          size={13}
        />
        <span>{t(m.quietContractTitle)}</span>
      </div>
      <p className="mt-0.5 text-[11px] leading-4 text-muted-foreground">
        {t(m.quietContractSubtitle)}
      </p>

      <div className="mt-2 divide-y divide-border/60">
        <ContractToggleRow
          checked={quietWhenUnchanged}
          description={t(m.quietWhenUnchangedDescription)}
          disabled={disabled}
          label={t(m.quietWhenUnchangedLabel)}
          onToggle={() => onChangeQuiet(!quietWhenUnchanged)}
          testId="routine-quiet-when-unchanged-switch"
        />
        <ContractToggleRow
          checked={failLoudOnMissingSource}
          description={t(m.failLoudOnMissingSourceDescription)}
          disabled={disabled}
          label={t(m.failLoudOnMissingSourceLabel)}
          onToggle={() => onChangeFailLoud(!failLoudOnMissingSource)}
          testId="routine-fail-loud-on-missing-source-switch"
        />
      </div>

      {lastQuietRunAt ? (
        <p
          className="mt-2 border-t border-border/60 pt-2 text-[11px] tabular-nums text-muted-foreground"
          data-testid="routine-dialog-last-quiet-run"
        >
          {t(m.lastQuietRunConfirmed, { when: formatWhen(lastQuietRunAt) })}
        </p>
      ) : null}
    </section>
  );
}

export interface RoutineQuietAndUpgradeSectionProps extends Omit<
  RoutineQuietContractFieldsProps,
  "lastQuietRunAt"
> {
  readonly client: TeamHubClient;
  readonly onSaved: (saved: TeamHubRoutine) => void;
  readonly routine?: TeamHubRoutine | null;
  readonly tenantId?: string | null;
}

export function RoutineQuietAndUpgradeSection({
  client,
  disabled,
  failLoudOnMissingSource,
  onChangeFailLoud,
  onChangeQuiet,
  onSaved,
  quietWhenUnchanged,
  routine,
  tenantId,
}: RoutineQuietAndUpgradeSectionProps) {
  return (
    <>
      <RoutineQuietContractFields
        disabled={disabled}
        failLoudOnMissingSource={failLoudOnMissingSource}
        lastQuietRunAt={routine?.last_quiet_run_at}
        onChangeFailLoud={onChangeFailLoud}
        onChangeQuiet={onChangeQuiet}
        quietWhenUnchanged={quietWhenUnchanged}
      />
      {routine && tenantId && routine.event_upgrade_suggestion ? (
        <EventUpgradeAdvisorCard
          client={client}
          compact
          onMutated={onSaved}
          routine={routine}
          tenantId={tenantId}
        />
      ) : null}
      {routine && tenantId && routine.event_upgrade_rollback_available ? (
        <EventUpgradeRollbackStrip
          client={client}
          onMutated={onSaved}
          routine={routine}
          tenantId={tenantId}
        />
      ) : null}
    </>
  );
}
