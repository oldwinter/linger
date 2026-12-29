import { fireEvent, waitFor } from "@testing-library/react";
import { expect } from "vitest";

import type { TestTeamHubRuntime } from "@/test/teamhub-test-runtime";

export async function submitWhenReady(button: HTMLElement) {
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
}

// The default directory belongs to the seed tenant. These dialog tests use
// their own Room, Agent and Tenant IDs, including during a Tenant switch.
export function installRoutineComputer(
  runtime: TestTeamHubRuntime,
  actorId: string,
) {
  const computer = {
    computer_id: "studio",
    display_name: "Studio Mac",
    status: "online",
    upgrade_required: false,
  };
  runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", ({ params }) => ({
    items: [
      {
        actor: {
          id: actorId,
          tenant_id: params.tenantId,
          display_name: "Studio Assistant",
        },
        created_by: { tenant_id: params.tenantId },
        runtime: { placement: { type: "local", computer_id: "studio" } },
      },
    ],
    page: { has_more: false },
  }));
  runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
    items: [
      computer,
      {
        computer_id: "other",
        display_name: "Other computer",
        status: "online",
      },
    ],
  }));
  return computer;
}
