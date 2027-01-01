import { describe, expect, it, vi } from "vitest";

import type { TeamHubApi } from "./teamhub-api";
import { createTeamHubAgentClient } from "./teamhub-agent-client";

describe("createTeamHubAgentClient", () => {
  it("keeps only computers with a nonblank string ID", async () => {
    const valid = {
      computer_id: "comp_studio",
      display_name: "Studio laptop",
      status: "online",
      workspace_grants: [],
      runtimes: [],
    };
    const client = createTeamHubAgentClient({
      GET: vi.fn().mockResolvedValue({
        data: {
          items: [
            null,
            false,
            "computer",
            { status: "online", display_name: "Nameless Computer Without ID" },
            { computer_id: "   ", status: "online" },
            { computer_id: 12 },
            valid,
          ],
        },
        response: new Response(),
      }),
    } as unknown as TeamHubApi);

    expect((await client.listTenantLocalComputers("tenant-1")).items).toEqual([
      valid,
    ]);
  });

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
              computer_id: "comp_no_runtimes",
              display_name: {},
              status: 12,
              workspace_grants: null,
            },
            {
              computer_id: "comp_with_runtimes",
              display_name: "Lab Mac",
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
        computer_id: "comp_no_runtimes",
        display_name: "comp_no_runtimes",
        status: "offline",
        runtimes: [],
        workspace_grants: [],
      },
      {
        computer_id: "comp_with_runtimes",
        display_name: "Lab Mac",
        status: "offline",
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
