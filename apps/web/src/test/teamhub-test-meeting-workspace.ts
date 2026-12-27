import {
  teamHubErrorResponse,
  type TeamHubTestServer,
} from "./teamhub-test-server";

/**
 * Installs default Wave 1 meeting-workspace routes for `TeamHubTestServer`.
 * Returns HTTP 501 by default so unrelated tests that mount `MeetingReader`
 * or `RecordingWindow` exercise graceful backward-compatible degradation
 * without failing `assertNoUnhandledTestRoutes`; feature tests override these
 * routes with concrete fixtures via `server.on(...)`.
 */
export function installMeetingWorkspaceSeedRoutes(
  server: TeamHubTestServer,
): void {
  const register = server.on.bind(server) as unknown as (
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    handler: () => unknown,
  ) => unknown;

  const unsupported = () =>
    teamHubErrorResponse(
      501,
      "NOT_IMPLEMENTED",
      "Meeting workspace endpoint not enabled in test seed",
    );

  register(
    "GET",
    "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/memo",
    unsupported,
  );
  register(
    "GET",
    "/v0/tenants/{tenantId}/me/meetings/{captureSessionId}/transcript",
    unsupported,
  );
  register("GET", "/v0/tenants/{tenantId}/me/meetings/templates", unsupported);
  register(
    "GET",
    "/v0/tenants/{tenantId}/me/meetings/preferences",
    unsupported,
  );
}
