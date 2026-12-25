import { Shield02Icon, Tick02Icon } from "@hugeicons/core-free-icons";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import type { TeamHubBrowserConnectionStatus } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { computersMessages } from "../../computers.messages";
import { extensionGuideMessages as messages } from "./extension-guide.messages";

export function IsolatedBrowserReceipt({
  computer,
  onClose,
}: {
  computer: string;
  onClose: () => void;
}) {
  const t = useT();
  return (
    <ModalDialog
      title={t(messages.isolated)}
      size="sm"
      onClose={onClose}
      description={computer}
      footer={
        <Button tone="primary" onClick={onClose}>
          {t(commonMessages.done)}
        </Button>
      }
    >
      <p
        role="status"
        className="flex items-start gap-2 px-5 pb-1 text-sm leading-5 text-muted-foreground"
      >
        <Icon icon={Shield02Icon} size={18} className="shrink-0" />
        {t(messages.isolatedHint)}
      </p>
    </ModalDialog>
  );
}

export function ExtensionGuide({
  status,
  setup,
  card,
  disabled,
  switching,
  onSwitch,
}: {
  status: TeamHubBrowserConnectionStatus;
  setup: boolean;
  card: boolean;
  disabled: boolean;
  switching: boolean;
  onSwitch: () => void;
}) {
  const t = useT();
  const linked = status.mode === "user_chrome";
  const isolated = status.state === "isolated" && !linked;
  const installed = status.extension_installed;
  const pairing =
    status.pairing?.state === "pending" ||
    status.pairing?.state === "verifying";
  const grouped =
    linked && status.state === "connected" && status.extension === "linger";

  return (
    <div className="space-y-3">
      <div
        aria-live="polite"
        className="space-y-1 text-xs leading-5 text-muted-foreground"
      >
        {isolated ? (
          <>
            <p className="flex items-center gap-1.5 font-medium text-foreground">
              <Icon icon={Shield02Icon} size={16} />
              {t(messages.isolated)}
            </p>
            <p>{t(messages.isolatedHint)}</p>
          </>
        ) : linked && !grouped ? (
          <p>{t(messages.ungrouped)}</p>
        ) : status.state === "not_connected" ? (
          <p>{t(messages.notConnected)}</p>
        ) : null}
      </div>
      {setup || grouped ? (
        <section className="space-y-3 rounded-xl border border-border bg-muted/50 p-3">
          {isolated && setup && !pairing ? (
            <p className="text-sm font-medium">{t(messages.optionalChrome)}</p>
          ) : null}
          {pairing ? null : setup ? (
            <ol aria-label={t(messages.steps)} className="space-y-3">
              <Step
                number={1}
                done={installed === true}
                title={
                  installed === false
                    ? t(computersMessages.installLingerExtensionFirst)
                    : t(messages.enable)
                }
                hint={t(
                  installed === false
                    ? messages.installHint
                    : messages.enabledHint,
                )}
              />
              <Step
                number={2}
                title={t(messages.confirm)}
                hint={t(messages.confirmHint)}
              />
            </ol>
          ) : (
            <p className="flex items-center gap-2 text-sm font-medium">
              <span
                aria-hidden
                className="size-2 shrink-0 rounded-full bg-violet-500"
              />
              {t(messages.grouped)}
            </p>
          )}
          <p
            className={`text-xs leading-5 text-muted-foreground ${pairing ? "" : "border-t border-border pt-2"}`}
          >
            {t(messages.privacy)}
          </p>
        </section>
      ) : null}
      {card || !isolated ? (
        <div className="space-y-1.5">
          <Button
            aria-label={t(messages.switch)}
            className="w-full"
            disabled={disabled}
            loading={switching}
            onClick={onSwitch}
          >
            <Icon icon={Shield02Icon} size={15} />
            {t(messages.switch)}
          </Button>
          <p className="text-center text-xs leading-5 text-muted-foreground">
            {t(
              card
                ? messages.remember
                : linked
                  ? messages.switchLinked
                  : messages.switchHint,
            )}
          </p>
        </div>
      ) : null}
    </div>
  );
}

function Step({
  number,
  done,
  title,
  hint,
}: {
  number: number;
  done?: boolean;
  title: string;
  hint: string;
}) {
  return (
    <li className="flex items-start gap-2.5">
      <span
        aria-hidden
        className="grid size-5 shrink-0 place-items-center rounded-full bg-background text-xs font-medium text-foreground shadow-sm ring-1 ring-border"
      >
        {done ? <Icon icon={Tick02Icon} size={14} /> : number}
      </span>
      <div className="min-w-0 space-y-0.5">
        <p className="text-sm font-medium leading-5 text-foreground">{title}</p>
        <p className="text-xs leading-5 text-muted-foreground">{hint}</p>
      </div>
    </li>
  );
}
