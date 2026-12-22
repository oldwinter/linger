import { describe, expect, it, vi } from "vitest";

import type { TeamHubApi } from "./teamhub-api";
import { createTeamHubAgentClient } from "./teamhub-agent-client";

describe("createTeamHubAgentClient", () => {
  it("handles missing items and missing computer runtimes without crashing", async () => {
    const get = vi
      .fn()
      .mockResolvedValueOnce({
        data: {},
        response: new Response(null, { status: 200 }),
      })
      .mockResolvedValueOnce({
        data: {
          items: [
            {
              id: "comp_no_runtimes",
              name: "Studio Mac",
              workspace_grants: null,
            },
            {
              id: "comp_with_runtimes",
              name: "Lab Mac",
              runtimes: [
                null,
                { type: "codex" },
                { type: "unsupported_runtime" },
                { type: "claude" },
              ],
            },
          ],
        },
        response: new Response(null, { status: 200 }),
      });

    const client = createTeamHubAgentClient({
      GET: get,
    } as unknown as TeamHubApi);

    const emptyPage = await client.listTenantLocalComputers("tenant-1");
    expect(emptyPage.items).toEqual([]);

    const mixedPage = await client.listTenantLocalComputers("tenant-1");
    expect(mixedPage.items).toEqual([
      {
        id: "comp_no_runtimes",
        name: "Studio Mac",
        runtimes: [],
        workspace_grants: [],
      },
      {
        id: "comp_with_runtimes",
        name: "Lab Mac",
        runtimes: [{ type: "codex" }, { type: "claude" }],
        workspace_grants: [],
      },
    ]);
  });

  it("forwards optional AbortSignal in listTenantLocalComputers", async () => {
    const get = vi.fn().mockResolvedValueOnce({
      data: { items: [] },
      response: new Response(null, { status: 200 }),
    });
    const client = createTeamHubAgentClient({
      GET: get,
    } as unknown as TeamHubApi);

    const abortController = new AbortController();
    await client.listTenantLocalComputers("tenant-1", {
      signal: abortController.signal,
    });

    expect(get).toHaveBeenCalledWith(
      "/v0/tenants/{tenantId}/local-computers",
      expect.objectContaining({
        params: { path: { tenantId: "tenant-1" } },
        signal: abortController.signal,
      }),
    );
  });
});
