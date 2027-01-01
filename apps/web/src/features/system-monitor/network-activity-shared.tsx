import { useRef } from "react";
import { Button } from "@/components/ui/button";
import { intranetTunnelMessages } from "@/features/companion/intranet-tunnel.messages";
import { citationsLingerxMessages } from "@/features/helpers/citations-lingerx/citations-lingerx.messages";
import { cliToolsNetworkSourceMessages } from "@/features/settings/tools-lingerx/cli-tools-lingerx/cli-tools-network-source.messages";
import { unifiedGatewayMessages } from "@/features/unified-gateway/unified-gateway.messages";
import type { ActivityEvent } from "@/features/teamhub/network-observation";
import { useT } from "@/i18n/use-translation";
import { byteLabel, type Activity } from "./network-activity";
import { networkMessages as m } from "./network-activity.messages";

const names = {
  model: m.model,
  search: m.search,
  memory: m.memory,
  probe: m.probe,
  download: m.download,
  "web-installer": m.webInstaller,
  pack: m.pack,
  update: m.update,
  catalog: m.catalog,
  gateway: m.gateway,
  unified_gateway: unifiedGatewayMessages.networkActivitySource,
  stream: m.stream,
  sync: m.sync,
  relay: m.relay,
  intranet_tunnel: intranetTunnelMessages.title,
  trust_a2a: m.trustA2A,
  garden: m.garden,
  companion: m.companion,
  publish: m.publish,
  control: m.relayControl,
  data: m.data,
  entitlement: m.entitlement,
  vault: m.vault,
  attachment: m.attachment,
  login: m.login,
  pairing: m.pairing,
  media: m.media,
  world_radio: m.worldRadio,
  atlas_video: m.atlasVideo,
  citation_favicon: citationsLingerxMessages.networkActivitySource,
  cli_tools: cliToolsNetworkSourceMessages.networkActivitySource,
  query: m.query,
  url: m.url,
  prompt: m.prompt,
  audio: m.audio,
  video: m.video,
  image: m.image,
  text: m.text,
  metadata: m.metadata,
  active: m.active,
  pending: m.pending,
  receiving: m.receiving,
  complete: m.complete,
  cancelled: m.cancelled,
  failed: m.failed,
  partial: m.partialTransfer,
  sent: m.sent,
  redirect: m.redirect,
  blocked: m.blocked,
  local: m.local,
  lan: m.lan,
  internet: m.internet,
  unknown: m.unknown,
  proxy: m.proxy,
  browser: m.sourceBrowser,
  mcp: m.mcp,
  channel: m.channel,
  preview: m.preview,
  updater: m.updater,
  url_preview: m.urlPreview,
  model_download: m.modelDownload,
  app_update: m.appUpdate,
  pinned_card: m.pinnedCard,
  diagnostics: m.diagnostics,
  tool: m.tool,
  auth: m.auth,
};
export function label(key: string) {
  return Object.hasOwn(names, key)
    ? names[key as keyof typeof names]
    : m.unknown;
}
export function Approval({
  activity,
  request,
}: {
  activity: Activity;
  request: ActivityEvent;
}) {
  const t = useT();
  const { control } = activity;
  const submittingRef = useRef(false);
  const submitDecision = (action: "approve" | "deny") => {
    if (submittingRef.current || control.isPending) return;
    submittingRef.current = true;
    control.mutate(
      { action, id: request.id },
      {
        onSettled: () => {
          submittingRef.current = false;
        },
      },
    );
  };
  return (
    <div
      className="space-y-2 rounded-xl border border-border bg-card p-3 text-xs"
      role="status"
    >
      <p className="font-medium">
        {t(m.consent, {
          kind: t(label(request.kind)),
          host: request.target,
          amount: request.estimated ? t(m.unknown) : byteLabel(request.sent),
        })}
      </p>
      <p className="text-muted-foreground">{t(m.approvalHint)}</p>
      <div className="flex flex-wrap gap-2">
        <Button
          data-voice-risk="never"
          size="compact"
          disabled={control.isPending}
          onClick={() => submitDecision("deny")}
        >
          {t(m.deny)}
        </Button>
        <Button
          data-voice-risk="never"
          size="compact"
          tone="primary"
          disabled={control.isPending}
          onClick={() => submitDecision("approve")}
        >
          {t(m.allow)}
        </Button>
      </div>
    </div>
  );
}
export function Transfer({
  up,
  down,
  estimate,
  rate = false,
}: {
  up: number;
  down: number;
  estimate: boolean;
  rate?: boolean;
}) {
  return (
    <span className="inline-flex flex-wrap gap-x-1.5 tabular-nums">
      <span className="whitespace-nowrap">
        {estimate ? "≈ " : ""}↑ {byteLabel(up)}
        {rate && up > 0 && "/s"}
      </span>
      <span className="whitespace-nowrap">
        ↓ {byteLabel(down)}
        {rate && down > 0 && "/s"}
      </span>
    </span>
  );
}
