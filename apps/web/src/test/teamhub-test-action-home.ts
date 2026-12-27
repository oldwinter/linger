import type { TeamHubTestServer } from "./teamhub-test-server";

/**
 * Installs default Today's Action Desk seed routes for tests that mount
 * Simple Mode Home, Briefing, Live Center, or Account Settings.
 */
export function installActionHomeSeedRoutes(server: TeamHubTestServer): void {
  let subsessionCompletionNotifications = false;
  server
    .on("GET", "/v0/account/notification-preferences", () => ({
      subsession_completion_notifications: subsessionCompletionNotifications,
    }))
    .on("PUT", "/v0/account/notification-preferences", ({ body }) => {
      const payload = (body ?? {}) as {
        subsession_completion_notifications?: boolean;
      };
      subsessionCompletionNotifications = Boolean(
        payload.subsession_completion_notifications,
      );
      return {
        subsession_completion_notifications: subsessionCompletionNotifications,
      };
    })
    .on("GET", "/v0/tenants/{tenantId}/action-home", () => ({
      counts: {
        connector_alert: 0,
        due_followup: 0,
        look_around: 0,
        muted: 0,
        needs_you: 0,
        total: 0,
      },
      generated_at: new Date().toISOString(),
      items: [],
      muted_rules: [],
    }))
    .on("GET", "/v0/tenants/{tenantId}/action-home/mutes", () => ({
      items: [],
    }))
    .on("POST", "/v0/tenants/{tenantId}/action-home/mutes", ({ body }) => {
      const payload = (body ?? {}) as {
        category?: string;
        label?: string;
        rule_key?: string;
        source?:
          | "connector_alert"
          | "due_followup"
          | "look_around"
          | "needs_you";
      };
      const rule = {
        category: payload.category ?? "general",
        label: payload.label ?? "Proactive suggestions",
        muted_at: new Date().toISOString(),
        rule_key: payload.rule_key ?? "look_around.general",
        source: payload.source ?? ("look_around" as const),
      };
      return { items: [rule], rule };
    })
    .on("DELETE", "/v0/tenants/{tenantId}/action-home/mutes/{ruleKey}", () => ({
      items: [],
    }))
    .on(
      "POST",
      "/v0/tenants/{tenantId}/action-home/tracking-items/{trackingItemId}/act",
      ({ body, params }) => {
        const payload = (body ?? {}) as {
          action?: "complete" | "reopen" | "reschedule";
          due_at?: string;
          expected_revision?: number;
        };
        return {
          due_at: payload.due_at,
          revision: (payload.expected_revision ?? 1) + 1,
          status: payload.action === "complete" ? "done" : "open",
          tracking_item_id: params.trackingItemId,
        };
      },
    );
}
