import {
  teamHubErrorResponse,
  type TeamHubTestServer,
} from "./teamhub-test-server";

export function installWikiProposalSeedRoutes(server: TeamHubTestServer) {
  server
    .on("GET", "/v0/tenants/{tenantId}/personal-wiki/proposals", () => ({
      items: [],
      pending_count: 0,
    }))
    .on(
      "POST",
      "/v0/tenants/{tenantId}/personal-wiki/proposals/{proposalId}/decision",
      ({ params }) =>
        teamHubErrorResponse(
          404,
          "NOT_FOUND",
          `Proposal ${params.proposalId} not found`,
        ),
    );
}
