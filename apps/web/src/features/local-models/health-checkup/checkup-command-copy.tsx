import { Copy01Icon, Tick02Icon } from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useInterfaceMode as useWorkspaceInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { checkupMessages as m } from "./local-model-checkup.messages";

export const useCheckupInterfaceMode = useWorkspaceInterfaceMode;

export const CHECKUP_DANGER_SURFACE_CLASS =
  "border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)]/45";

export const CHECKUP_TOGGLE_LINK_CLASS =
  "inline-flex items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground";

export async function copyCommandText(command: string): Promise<boolean> {
  if (
    typeof navigator === "undefined" ||
    typeof navigator.clipboard?.writeText !== "function"
  ) {
    return false;
  }
  try {
    await navigator.clipboard.writeText(command);
    return true;
  } catch {
    return false;
  }
}

export function CopyCommandButton({
  command,
  compact = false,
  className,
}: {
  readonly command: string;
  readonly compact?: boolean;
  readonly className?: string;
}) {
  const t = useT();
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    },
    [],
  );

  async function handleCopy() {
    const ok = await copyCommandText(command);
    setState(ok ? "copied" : "failed");
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      setState("idle");
      timerRef.current = null;
    }, 2_000);
  }

  return (
    <Button
      className={className}
      data-copy-state={state}
      onClick={() => void handleCopy()}
      size="compact"
      tone={state === "copied" ? "subtle" : "secondary"}
    >
      <Icon
        icon={state === "copied" ? Tick02Icon : Copy01Icon}
        size={compact ? 12 : 13}
      />
      <span>
        {state === "copied"
          ? t(m.commandCopied)
          : state === "failed"
            ? t(m.commandCopyFailed)
            : t(m.copyCommandButton)}
      </span>
    </Button>
  );
}

export function ExternalCommandBlock({
  command,
  heading,
  className,
}: {
  readonly command: string;
  readonly heading?: string;
  readonly className?: string;
}) {
  const t = useT();
  return (
    <div
      className={cn(
        "space-y-1.5 rounded-lg border border-border bg-muted/40 p-2.5",
        className,
      )}
      data-external-command-block=""
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[11px] font-medium text-muted-foreground">
          {heading ?? t(m.externalCommandHeading)}
        </span>
        <CopyCommandButton command={command} compact />
      </div>
      <pre className="overflow-x-auto rounded-md bg-background/80 px-2.5 py-2 font-mono text-[11px] leading-relaxed text-foreground">
        <code>{command}</code>
      </pre>
    </div>
  );
}
