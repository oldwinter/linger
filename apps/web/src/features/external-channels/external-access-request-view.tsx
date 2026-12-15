import "@/app/room-chat-surface.css";
import { LinkSquare02Icon } from "@hugeicons/core-free-icons";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import { externalChannelsMessages as m } from "./external-channels.messages";

type ExternalAccessRequestView =
  components["schemas"]["ExternalAccessRequestDecisionView"];

function providerDisplayName(
  provider: ExternalAccessRequestView["provider"],
  t: ReturnType<typeof useT>,
) {
  switch (provider) {
    case "slack":
      return t(m.providerSlack);
    case "github":
      return t(m.providerGitHub);
    case "linear":
      return t(m.providerLinear);
    default:
      return String(provider ?? "");
  }
}

function safeHttpUrl(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!/^https?:\/\/[^/\s]\S*$/iu.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.hostname
      ? trimmed
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Renders the details of an `external_access_request` Typed Card so the Agent's
 * Sponsor can inspect who tried to ask the Agent from Slack, GitHub, or Linear
 * before granting or declining access.
 */
export function ExternalAccessRequestDecisionView({
  view,
}: {
  view: ExternalAccessRequestView;
}) {
  const t = useT();
  const externalHref = safeHttpUrl(view.external_url);
  const workspaceLabel =
    view.workspace_name && view.workspace_name !== view.workspace_id
      ? `${view.workspace_name} (${view.workspace_id})`
      : view.workspace_name || view.workspace_id;
  const requesterLabel =
    view.external_display_name &&
    view.external_display_name !== view.external_user_id
      ? `${view.external_display_name} (${view.external_user_id})`
      : view.external_display_name || view.external_user_id;
  const threadCoords = [view.channel_id, view.thread_id]
    .filter(Boolean)
    .join(" · ");

  return (
    <div className="space-y-2 text-xs text-app-muted">
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        <dt className="font-medium text-app-body">
          {t(m.accessRequestRequesterLabel)}
        </dt>
        <dd className="[overflow-wrap:anywhere]">{requesterLabel}</dd>
        <dt className="font-medium text-app-body">
          {t(m.accessRequestProviderLabel)}
        </dt>
        <dd>{providerDisplayName(view.provider, t)}</dd>
        <dt className="font-medium text-app-body">
          {t(m.accessRequestWorkspaceLabel)}
        </dt>
        <dd className="[overflow-wrap:anywhere]">{workspaceLabel}</dd>
        {threadCoords ? (
          <>
            <dt className="font-medium text-app-body">
              {t(m.accessRequestThreadLabel)}
            </dt>
            <dd className="[overflow-wrap:anywhere]">{threadCoords}</dd>
          </>
        ) : null}
      </dl>

      {view.message_preview ? (
        <div className="rounded-md border border-border/70 bg-muted/40 p-2">
          <div className="mb-1 text-[11px] font-medium text-app-body">
            {t(m.accessRequestPreviewLabel)}
          </div>
          <p className="whitespace-pre-wrap text-xs text-app-muted [overflow-wrap:anywhere]">
            {view.message_preview}
          </p>
        </div>
      ) : null}

      {externalHref ? (
        <div>
          <a
            className="typed-card-link inline-flex items-center gap-1"
            href={externalHref}
            rel="noopener noreferrer"
            target="_blank"
          >
            <Icon icon={LinkSquare02Icon} size={13} />
            {t(m.accessRequestOpenExternal)}
          </a>
        </div>
      ) : null}

      <p className="text-[11px] text-app-subtle [overflow-wrap:anywhere]">
        {t(m.accessRequestSecurityNote, { agent: view.agent_display_name })}
      </p>
    </div>
  );
}
