import {
  Alert02Icon,
  CheckmarkCircle02Icon,
  Copy01Icon,
  LinkSquare02Icon,
} from "@hugeicons/core-free-icons";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { isRejectedUrlInput } from "@/lib/garden-payload-guards";

import { wikiLivingMessages as m } from "./wiki-living.messages";
import { buildAbsoluteShareUrl, sanitizeWikiSharePath } from "./wiki-share-url";
import { wikiGardenShareMessages as shareM } from "./wiki-share-url.messages";

type WikiGardenSnapshotSummary =
  components["schemas"]["WikiGardenSnapshotSummary"];

export type SnapshotCopyState = "idle" | "copied" | "failed";

export interface WikiGardenSnapshotBannerProps {
  readonly copyState: SnapshotCopyState;
  readonly onCopyLink: (sharePath: string | undefined) => void;
  readonly snapshot: WikiGardenSnapshotSummary;
}

/**
 * Renders the one-time share banner for a newly published Public Garden
 * snapshot after validating `share_path`. Unsafe or malformed URLs are never
 * rendered into clickable anchors or copy boxes.
 */
export function WikiGardenSnapshotBanner({
  copyState,
  onCopyLink,
  snapshot,
}: WikiGardenSnapshotBannerProps) {
  const t = useT();
  const safeHref = sanitizeWikiSharePath(snapshot.share_path);
  const safeAbsoluteUrl = buildAbsoluteShareUrl(snapshot.share_path);
  const hasRejectedSharePath = isRejectedUrlInput(
    snapshot.share_path,
    safeHref,
  );

  return (
    <div
      className="rounded-lg border border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] p-3 text-xs text-[var(--app-status-success-text)]"
      role="status"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-semibold">{t(m.gardenSnapshotCreatedTitle)}</p>
        {safeHref || safeAbsoluteUrl ? (
          <div className="flex flex-wrap items-center gap-2">
            {safeAbsoluteUrl ? (
              <Button
                className="h-auto min-h-11 sm:min-h-8"
                onClick={() => onCopyLink(snapshot.share_path)}
                size="compact"
                tone="secondary"
              >
                <Icon
                  icon={
                    copyState === "copied" ? CheckmarkCircle02Icon : Copy01Icon
                  }
                  size={13}
                />
                <span>
                  {copyState === "copied"
                    ? t(m.gardenSnapshotCopiedLink)
                    : copyState === "failed"
                      ? t(m.gardenCopyFailed)
                      : t(m.gardenSnapshotCopyLink)}
                </span>
              </Button>
            ) : null}
            {safeHref ? (
              <a
                className="inline-flex min-h-11 items-center gap-1 rounded-md border border-app-border bg-app-surface px-2.5 py-1 font-medium text-app-ink hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
                href={safeHref}
                rel="noopener noreferrer"
                target="_blank"
              >
                <Icon icon={LinkSquare02Icon} size={13} />
                <span>{t(m.gardenSnapshotOpenLink)}</span>
              </a>
            ) : null}
          </div>
        ) : null}
      </div>
      {safeHref ? (
        <p className="mt-1 opacity-90">{t(m.gardenSnapshotCreatedHint)}</p>
      ) : null}
      {safeAbsoluteUrl ? (
        <code className="mt-2 block overflow-x-auto rounded border border-current/20 bg-app-surface px-2.5 py-1.5 font-mono text-[11px] text-app-ink">
          {safeAbsoluteUrl}
        </code>
      ) : null}
      {hasRejectedSharePath ? (
        <div
          className="mt-2 flex items-start gap-2 rounded-md border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-2.5 py-2 text-[var(--app-status-danger-text)]"
          data-testid="garden-snapshot-unsafe-share-notice"
          role="alert"
        >
          <Icon className="mt-0.5 shrink-0" icon={Alert02Icon} size={14} />
          <span>{t(shareM.unsafeSharePathNotice)}</span>
        </div>
      ) : null}
    </div>
  );
}
