import type { TeamHubTestSeed } from "./teamhub-seed";
import type { TeamHubTestServer } from "./teamhub-test-server";

export function installLocalVaultSeedRoutes(
  server: TeamHubTestServer,
  seed: TeamHubTestSeed,
) {
  server
    .on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: seed.localComputers,
    }))
    .on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-vaults",
      ({ params }) => {
        const computer = seed.localComputers.find(
          (item) => item.computer_id === params.computerId,
        );
        if (!computer) {
          return {
            body: {
              error: {
                code: "LOCAL_COMPUTER_NOT_FOUND",
                message: "LOCAL_COMPUTER_NOT_FOUND",
                request_id: "req-test",
              },
            },
            status: 404,
          };
        }
        return {
          computer_id: computer.computer_id,
          items: [],
          online: computer.status === "online",
          supported: true,
          viewer_is_owner: true,
        };
      },
    )
    .on(
      "GET",
      "/v0/tenants/{tenantId}/agents/{agentId}/knowledge-sources",
      () => ({
        items: [],
      }),
    );
}
