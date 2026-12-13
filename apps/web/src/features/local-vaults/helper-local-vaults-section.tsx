import {
  BookOpen01Icon,
  LinkSquare01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";

import {
  attachLocalVaultToHelper,
  detachKnowledgeSourceFromHelper,
  listHelperKnowledgeSources,
  localVaultComputersQuery,
} from "./api";
import { LocalVaultsPanel } from "./local-vaults-panel";
import { localVaultsMessages as m } from "./local-vaults.messages";
import { buildLingerAskDeepLink, type LocalVaultStatus } from "./types";

export interface HelperLocalVaultsSectionProps {
  readonly tenantId: string;
  readonly agentActorId: string;
  readonly agentHandle?: string;
  readonly canEdit?: boolean;
}

export function HelperLocalVaultsSection({
  tenantId,
  agentActorId,
  agentHandle,
  canEdit = true,
}: HelperLocalVaultsSectionProps) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const [copiedLink, setCopiedLink] = useState(false);

  const computersQuery = useQuery({
    ...localVaultComputersQuery(client, tenantId),
    enabled: Boolean(tenantId),
  });
  const computers = computersQuery.data?.items ?? [];
  const activeComputer =
    computers.find((c) => c.status === "online") ?? computers[0];

  const sourcesQueryKey = [
    "helper-knowledge-sources",
    tenantId,
    agentActorId,
  ] as const;

  const sourcesQuery = useQuery({
    queryKey: sourcesQueryKey,
    queryFn: ({ signal }) =>
      listHelperKnowledgeSources({
        client: client.api,
        tenantId,
        agentId: agentActorId,
        signal,
      }),
    enabled: Boolean(tenantId && agentActorId),
  });

  const attachedByVaultId = useMemo(() => {
    const map = new Map<string, string>();
    for (const source of sourcesQuery.data ?? []) {
      if (source.source_kind === "local_vault" && source.local_vault_id) {
        map.set(source.local_vault_id, source.id);
      }
    }
    return map;
  }, [sourcesQuery.data]);

  const attachedVaultIds = useMemo(
    () => new Set(attachedByVaultId.keys()),
    [attachedByVaultId],
  );

  const agentSlug = agentHandle?.trim() || agentActorId;
  const askDeepLink = buildLingerAskDeepLink({ agent: agentSlug });

  const handleToggleAttach = async (
    vault: LocalVaultStatus,
    attach: boolean,
  ) => {
    if (attach) {
      const compId = activeComputer?.computer_id;
      if (!compId) {
        throw new Error(t(m.connectComputerFirst));
      }
      await attachLocalVaultToHelper({
        client: client.api,
        tenantId,
        agentId: agentActorId,
        computerId: compId,
        vault,
      });
    } else {
      const sourceId = attachedByVaultId.get(vault.vault_id);
      if (sourceId) {
        await detachKnowledgeSourceFromHelper({
          client: client.api,
          tenantId,
          agentId: agentActorId,
          sourceId,
        });
      }
    }
    await queryClient.invalidateQueries({ queryKey: sourcesQueryKey });
  };

  return (
    <section
      className="min-w-0 space-y-3 border-t border-border px-4 py-4"
      data-helper-local-vaults-section="true"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
            <Icon icon={BookOpen01Icon} size={15} />
            <span>{t(m.helperSectionTitle)}</span>
          </div>
          <p className="text-xs text-muted-foreground">
            {t(m.helperSectionDescription)}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <Button
            className="h-7 px-2 text-[11px]"
            onClick={() => {
              void writeClipboardText(askDeepLink).then(() => {
                setCopiedLink(true);
                setTimeout(() => setCopiedLink(false), 1600);
              });
            }}
            size="compact"
            tone="secondary"
            type="button"
          >
            <Icon icon={copiedLink ? Tick02Icon : LinkSquare01Icon} size={12} />
            <span>
              {copiedLink ? t(m.copiedLinkButton) : t(m.helperCopyAskLink)}
            </span>
          </Button>
          <Link
            className="inline-flex h-7 items-center rounded-md px-2 text-[11px] font-medium text-primary hover:underline"
            to={`/t/${encodeURIComponent(tenantId)}/settings/knowledge-vaults`}
          >
            {t(m.manageAllVaultsLink)}
          </Link>
        </div>
      </div>

      <LocalVaultsPanel
        agentRef={agentSlug}
        attachedVaultIds={attachedVaultIds}
        compact
        computerId={activeComputer?.computer_id}
        onToggleAttach={canEdit ? handleToggleAttach : undefined}
        showSearchBox
        tenantId={tenantId}
      />
    </section>
  );
}
