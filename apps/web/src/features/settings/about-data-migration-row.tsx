import {
  ArrowRight01Icon,
  Copy01Icon,
  Folder01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { Link, useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import type { DesktopAboutPathTarget } from "@/features/auth/desktop-update";
import { useT } from "@/i18n/use-translation";

import {
  aboutActionMessages,
  aboutSettingsMessages as m,
} from "./about-settings.messages";

export interface AboutDirectoryPathRow {
  readonly hint: string;
  readonly key: DesktopAboutPathTarget;
  readonly label: string;
  readonly value: string;
}

export function AboutDirectoriesSection({
  copiedKey,
  headingId,
  onCopyPath,
  onRevealPath,
  pathError,
  pathRows,
}: {
  copiedKey: string | null;
  headingId: string;
  onCopyPath: (key: DesktopAboutPathTarget, value: string) => void;
  onRevealPath: (key: DesktopAboutPathTarget) => void;
  pathError: string | null;
  pathRows: readonly AboutDirectoryPathRow[];
}) {
  const t = useT();
  const { tenantId } = useParams();
  if (pathRows.length === 0 && !tenantId) return null;

  return (
    <section
      aria-labelledby={headingId}
      className="rounded-2xl border border-border/70 bg-card p-6 shadow-outline"
      data-testid="about-directories-and-data"
    >
      <h2 className="text-sm font-medium text-foreground" id={headingId}>
        {t(m.pathsHeading)}
      </h2>
      {pathRows.length > 0 ? (
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
          {t(m.pathsDescription)}
        </p>
      ) : null}
      <div className="mt-4 divide-y divide-border/60">
        {pathRows.map((row) => (
          <div
            className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
            key={row.key}
          >
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-foreground">{row.label}</p>
              <p className="text-xs text-muted-foreground">{row.hint}</p>
              <code
                className="mt-1 block truncate font-mono text-[11px] text-muted-foreground"
                title={row.value}
              >
                {row.value}
              </code>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                aria-label={t(
                  copiedKey === `path:${row.key}`
                    ? aboutActionMessages.copiedPath
                    : aboutActionMessages.copyPath,
                  { folder: row.label },
                )}
                onClick={() => onCopyPath(row.key, row.value)}
                size="compact"
                tone="ghost"
              >
                <Icon
                  icon={
                    copiedKey === `path:${row.key}` ? Tick02Icon : Copy01Icon
                  }
                  size={13}
                />
                <span>
                  {copiedKey === `path:${row.key}`
                    ? t(m.copied)
                    : t(m.copyPath)}
                </span>
              </Button>
              <Button
                aria-label={t(aboutActionMessages.open, { target: row.label })}
                onClick={() => onRevealPath(row.key)}
                size="compact"
                tone="secondary"
              >
                <Icon icon={Folder01Icon} size={13} />
                <span>{t(m.openFolder)}</span>
              </Button>
            </div>
          </div>
        ))}
        {tenantId ? (
          <div className="flex flex-col gap-2 pt-3 pb-0 first:pt-0 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-foreground">
                {t(m.dataMigrationRowTitle)}
              </p>
              <p className="text-xs text-muted-foreground">
                {t(m.dataMigrationRowHint)}
              </p>
            </div>
            <Link
              className="inline-flex h-8 shrink-0 items-center gap-1.5 self-start rounded-lg border border-border bg-card px-3 text-xs font-medium text-foreground transition-colors hover:border-border-hover hover:bg-muted/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:self-center"
              data-testid="about-data-migration-link"
              to={`/t/${encodeURIComponent(tenantId)}/settings/data`}
            >
              <span>{t(m.dataMigrationRowAction)}</span>
              <Icon icon={ArrowRight01Icon} size={13} />
            </Link>
          </div>
        ) : null}
      </div>
      {pathError ? (
        <p
          className="mt-3 text-xs text-(--app-status-danger-text)"
          role="alert"
        >
          {pathError}
        </p>
      ) : null}
    </section>
  );
}
