import { Copy01Icon, Tick02Icon } from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { CopyValueButton } from "@/features/local-computer/computer-setup-instructions";
import { SettingsStatusBadge } from "@/features/settings/settings-ui";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";

import { cliToolsMessages as m } from "../cli-tools-lingerx.messages";
import type {
  CliToolJobAction,
  CliToolJobResponse,
  CliToolJobStatus,
} from "./cli-tools-queries";

export interface CliToolsLogDrawerProps {
  readonly toolName: string;
  readonly action: CliToolJobAction;
  readonly commandPreview: string;
  readonly job: CliToolJobResponse | null;
  readonly startedAtMs: number;
  readonly cancelling: boolean;
  readonly cancelError: string | null;
  readonly onCancel: () => void;
  readonly onClose: () => void;
}

function formatElapsedSeconds(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  if (mins === 0) return `${secs}s`;
  return `${mins}m ${String(secs).padStart(2, "0")}s`;
}

function statusBadgeTone(
  status: CliToolJobStatus,
): "neutral" | "warning" | "danger" {
  switch (status) {
    case "failed":
      return "danger";
    case "cancelled":
      return "warning";
    default:
      return "neutral";
  }
}

function formatTerminalJobError(
  job: CliToolJobResponse | null,
  t: Translate,
): string {
  const code = job?.error_code?.trim().toUpperCase();
  if (code === "AIRGAP_BLOCKED") return t(m.errorAirgapBlocked);
  if (code === "CLI_TOOL_JOB_TIMEOUT") return t(m.logDrawerErrorTimeout);
  if (code === "CLI_TOOL_JOB_FAILED") return t(m.logDrawerErrorFailed);
  return job?.error_message?.trim() || t(m.logDrawerFailedFallback);
}

export function CliToolsLogDrawer({
  toolName,
  action,
  commandPreview,
  job,
  startedAtMs,
  cancelling,
  cancelError,
  onCancel,
  onClose,
}: CliToolsLogDrawerProps) {
  const t = useT();
  const commandRef = useRef<HTMLElement>(null);
  const outputRef = useRef<HTMLPreElement>(null);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const [copiedLog, setCopiedLog] = useState(false);

  const status: CliToolJobStatus = job?.status ?? "running";
  const isRunning = status === "running";
  const effectiveCommand = job?.command_preview?.trim() || commandPreview;
  const logLines = job?.log_lines ?? [];

  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!isRunning) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [isRunning, startedAtMs]);

  useEffect(() => {
    const el = outputRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [logLines.length]);

  useEffect(
    () => () => {
      window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const finishedMs =
    !isRunning && job?.finished_at ? Date.parse(job.finished_at) : Number.NaN;
  const parsedStartedMs = job?.started_at
    ? Date.parse(job.started_at)
    : Number.NaN;
  const effectiveStartMs = Number.isFinite(parsedStartedMs)
    ? parsedStartedMs
    : startedAtMs;
  const elapsedSeconds = Number.isFinite(finishedMs)
    ? (finishedMs - effectiveStartMs) / 1_000
    : (nowMs - effectiveStartMs) / 1_000;

  const title =
    action === "upgrade"
      ? t(m.logDrawerUpgradeTitle, { name: toolName })
      : action === "uninstall"
        ? t(m.logDrawerUninstallTitle, { name: toolName })
        : t(m.logDrawerInstallTitle, { name: toolName });

  const statusLabel =
    status === "succeeded"
      ? t(m.logDrawerStatusSucceeded)
      : status === "failed"
        ? t(m.logDrawerStatusFailed)
        : status === "cancelled"
          ? t(m.logDrawerStatusCancelled)
          : t(m.logDrawerStatusRunning);

  const handleCopyLog = () => {
    const payload = [
      effectiveCommand ? `$ ${effectiveCommand}` : "",
      ...logLines,
    ]
      .filter(Boolean)
      .join("\n");
    void writeClipboardText(payload).then(
      () => {
        window.clearTimeout(copyTimerRef.current);
        setCopiedLog(true);
        copyTimerRef.current = window.setTimeout(
          () => setCopiedLog(false),
          1_500,
        );
      },
      () => undefined,
    );
  };

  return (
    <ModalDialog
      closeOnBackdrop={!isRunning}
      description={
        <span className="flex flex-wrap items-center gap-2">
          <SettingsStatusBadge tone={statusBadgeTone(status)}>
            {statusLabel}
          </SettingsStatusBadge>
          <span
            className="text-xs text-muted-foreground tabular-nums"
            data-testid="cli-tools-log-elapsed"
          >
            {t(m.logDrawerElapsed, {
              elapsed: formatElapsedSeconds(elapsedSeconds),
            })}
          </span>
        </span>
      }
      footer={
        <>
          <Button
            data-testid="cli-tools-log-copy"
            disabled={logLines.length === 0 && !effectiveCommand}
            onClick={handleCopyLog}
            size="compact"
            tone="secondary"
            type="button"
          >
            <Icon icon={copiedLog ? Tick02Icon : Copy01Icon} size={14} />
            <span>
              {t(copiedLog ? m.logDrawerCopiedLog : m.logDrawerCopyLog)}
            </span>
          </Button>
          {isRunning ? (
            <Button
              data-testid="cli-tools-log-cancel"
              data-voice-risk="never"
              disabled={cancelling}
              loading={cancelling}
              onClick={onCancel}
              size="compact"
              tone="danger"
              type="button"
            >
              {t(
                cancelling ? m.logDrawerCancellingTask : m.logDrawerCancelTask,
              )}
            </Button>
          ) : null}
          <Button
            data-testid="cli-tools-log-close"
            data-voice-close=""
            onClick={onClose}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(m.logDrawerClose)}
          </Button>
        </>
      }
      onClose={onClose}
      size="lg"
      title={title}
    >
      <div className="space-y-4 px-5 py-3" data-testid="cli-tools-log-drawer">
        {effectiveCommand ? (
          <div className="space-y-1.5">
            <p className="text-xs font-medium text-muted-foreground">
              {t(m.logDrawerCommandLabel)}
            </p>
            <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/50 px-3 py-2">
              <code
                className="min-w-0 flex-1 font-mono text-xs text-foreground [overflow-wrap:anywhere]"
                data-testid="cli-tools-log-command"
                ref={commandRef}
              >
                {effectiveCommand}
              </code>
              <CopyValueButton
                selectionTargetRef={commandRef}
                value={effectiveCommand}
              />
            </div>
          </div>
        ) : null}

        <div className="space-y-1.5">
          <p className="text-xs font-medium text-muted-foreground">
            {t(m.logDrawerOutputLabel)}
          </p>
          <pre
            className="max-h-72 min-h-32 overflow-x-auto overflow-y-auto rounded-lg border border-border bg-muted/50 p-3 font-mono text-xs leading-5 text-foreground whitespace-pre-wrap [overflow-wrap:anywhere]"
            data-testid="cli-tools-log-output"
            ref={outputRef}
          >
            {logLines.length > 0
              ? logLines.join("\n")
              : t(m.logDrawerWaitingOutput)}
          </pre>
          {job?.truncated ? (
            <p
              className="text-xs text-muted-foreground"
              data-testid="cli-tools-log-truncated"
            >
              {t(m.logDrawerTruncatedNotice)}
            </p>
          ) : null}
        </div>

        {status === "failed" ? (
          <p
            className="rounded-lg bg-[var(--app-status-danger-surface)] px-3 py-2 text-xs text-app-danger"
            data-testid="cli-tools-log-error"
            role="alert"
          >
            {formatTerminalJobError(job, t)}
          </p>
        ) : null}

        {cancelError ? (
          <p
            className="rounded-lg bg-[var(--app-status-danger-surface)] px-3 py-2 text-xs text-app-danger"
            role="alert"
          >
            {cancelError}
          </p>
        ) : null}
      </div>
    </ModalDialog>
  );
}
