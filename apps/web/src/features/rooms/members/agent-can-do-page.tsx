import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "react-router";

import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { tenantAgentsQueryOptions } from "@/features/rooms/room-queries";
import { AgentSkillsManager } from "@/features/skills/agent-skills-manager";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import { agentCanDoMessages as m } from "./agent-can-do.messages";

/** Full-page Skills manager for one Agent (linked from Agent Info and direct URLs). */
export function AgentCanDoPage() {
  const { client } = useTeamHubRuntime();
  const t = useT();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const agentId = requireRoomRouteParam(useParams().agentId, "Agent");
  const agents = useQuery(tenantAgentsQueryOptions(client, tenantId));
  const agent = agents.data?.items.find((item) => item.actor.id === agentId);
  const name = agent?.actor.display_name ?? t(m.defaultAgentName);

  return (
    <main className="min-h-0 flex-1 overflow-y-auto bg-app-surface px-5 py-7">
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-6">
        <header>
          <h1 className="text-xl text-foreground">{t(m.title, { name })}</h1>
          <p className="mt-2 text-sm text-muted-foreground">{t(m.subtitle)}</p>
        </header>
        <AgentSkillsManager agentId={agentId} tenantId={tenantId} />
        <Link
          className="text-sm text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          to={`/t/${encodeURIComponent(tenantId)}/rooms`}
        >
          {t(m.backToMessages)}
        </Link>
      </div>
    </main>
  );
}
