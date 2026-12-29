import { Button } from "@/components/ui/button";
import { useT } from "@/i18n/use-translation";

import { anotherMeChannelsMessages } from "../side-chat/another-me-channels-lingerx/another-me-channels.messages";
import { channelSettingsHref } from "../side-chat/another-me-channels-lingerx/channel-registry";

import type { useRoutinePreflight } from "./routine-preflight";

export function RoutinePreflightPanel({
  status,
  tenantId,
  onSave,
  resumed,
  error,
}: {
  status: ReturnType<typeof useRoutinePreflight>;
  tenantId?: string;
  onSave: () => void;
  resumed: boolean;
  error: string | null;
}) {
  const { copy, checking, blocked, missingApps, missingComputers, recheck } =
    status;
  const t = useT();
  const root = tenantId ? `/t/${encodeURIComponent(tenantId)}` : null;
  if (!blocked && !resumed && !checking && !error) return null;
  return (
    <div className="flex min-w-0 flex-col gap-2 text-xs leading-4">
      {checking ? (
        <p aria-live="polite" className="text-muted-foreground">
          {copy.checking}
        </p>
      ) : blocked ? (
        <div className="flex flex-col gap-2.5 rounded-lg border border-(--app-status-warning-text)/30 bg-(--app-status-warning-surface) p-3">
          {[
            {
              title: copy.apps,
              issues: missingApps,
              links: [
                ...(root && missingApps.some((issue) => !issue.channel)
                  ? [{ action: copy.connect, href: `${root}/apps` }]
                  : []),
                ...(tenantId && missingApps.some((issue) => issue.channel)
                  ? [
                      {
                        action: t(
                          anotherMeChannelsMessages.channelSettingsButton,
                        ),
                        href: channelSettingsHref(tenantId),
                      },
                    ]
                  : []),
              ],
            },
            {
              title: copy.computers,
              issues: missingComputers,
              links: root
                ? [{ action: copy.manage, href: `${root}/settings/computers` }]
                : [],
            },
          ].map(({ title, issues, links }) =>
            issues.length > 0 ? (
              <section key={title} aria-label={title}>
                <div className="flex flex-wrap items-center justify-between gap-1">
                  <h3 className="font-semibold text-foreground">{title}</h3>
                  {links.map(({ action, href }) => (
                    <a
                      key={href}
                      className="font-medium underline underline-offset-2"
                      href={href}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {action}
                    </a>
                  ))}
                </div>
                <ul className="mt-0.5 text-muted-foreground">
                  {issues.map(({ name, reason }, index) => (
                    <li key={index} className="wrap-anywhere">
                      {name} · {reason}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null,
          )}
          <p className="text-muted-foreground">{copy.local}</p>
          <div className="flex flex-wrap gap-1.5">
            <Button
              size="compact"
              tone="secondary"
              type="button"
              onClick={onSave}
            >
              {copy.save}
            </Button>
            <Button
              size="compact"
              tone="ghost"
              type="button"
              onClick={() => void recheck()}
            >
              {copy.check}
            </Button>
          </div>
        </div>
      ) : resumed ? (
        <p role="status" className="text-(--app-status-success-text)">
          {copy.ready}
        </p>
      ) : null}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
