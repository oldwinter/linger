import http from "node:http";
import type { AddressInfo } from "node:net";

import type { TenantRunningTask } from "@/features/rooms/use-room-activity";
import type {
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";
import { createTeamHubTestSeed } from "@/test/teamhub-seed";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

export interface AuditFixtureServerHandle {
  readonly baseUrl: string;
  close(): Promise<void>;
  readonly defaultRoutes: readonly string[];
  readonly tenantId: string;
}

function buildSeededBackgroundTasks(
  nowIso: string,
  earlierIso: string,
): TenantRunningTask[] {
  return [
    {
      assignee_agent_id: "actor-codex",
      assignee_name: "Codex",
      latest_summary: "Inspecting release checks across room-chat and docks...",
      origin_room_id: "room-product-v0",
      started_at: earlierIso,
      status: "running",
      task_id: "task-audit-bg-1",
      title: "Audit RoomExecutionDock popover visibility",
      work_item_id: "work-item-typed-card",
    },
    {
      assignee_agent_id: "actor-lev8",
      assignee_name: "Lev8 GTM",
      latest_summary: "Cross-checking dashboard filter chips and drawers...",
      origin_room_id: "room-product-v0",
      started_at: nowIso,
      status: "running",
      task_id: "task-audit-bg-2",
      title: "Verify all Web interactive controls",
      work_item_id: "work-item-enterprise-readiness",
    },
    {
      assignee_agent_id: "actor-codex",
      assignee_name: "Codex",
      latest_summary: "Waiting for approval before promoting release tag",
      origin_room_id: "room-gtm-launch",
      started_at: nowIso,
      status: "waiting_for_approval",
      task_id: "task-audit-bg-approval",
      title: "Approve production bundle cut",
      work_item_id: "work-item-enterprise-readiness",
    },
    {
      assignee_agent_id: "actor-codex",
      assignee_name: "Codex",
      latest_summary: "Running combined foreground + background verification",
      origin_room_id: "room-structured-delivery",
      started_at: nowIso,
      status: "running",
      task_id: "task-audit-bg-combined",
      title: "Combined dock verification sweep",
      work_item_id: "work-item-typed-card",
    },
  ];
}

function buildActiveForegroundRun(nowIso: string): {
  readonly events: TeamHubRuntimePresentationEventRecord[];
  readonly runStatus: TeamHubRunStatus;
} {
  return {
    events: [
      {
        event: {
          steps: [
            { content: "Inspect room dock styles", status: "completed" },
            { content: "Verify popover expansion", status: "in_progress" },
          ],
          type: "plan.updated",
        },
        event_ordinal: "1",
        segment_id: "seg-audit-1",
      },
    ],
    runStatus: {
      agent: { display_name: "Codex", id: "actor-codex", kind: "agent" },
      created_at: nowIso,
      id: "run-status-audit-live",
      replied: false,
      revision: 1,
      room_id: "room-structured-delivery",
      run_id: "run-audit-live",
      status: "active",
      updated_at: nowIso,
    },
  };
}

/**
 * Starts an isolated in-process HTTP bridge around TeamHubTestServer on an
 * ephemeral loopback port so real Chromium can sweep the live Vite/built Web
 * app across every route and dock state without needing Postgres or TeamHub.
 */
export async function startAuditFixtureServer(): Promise<AuditFixtureServerHandle> {
  const seed = createTeamHubTestSeed();
  const now = Date.now();
  const nowIso = new Date(now - 2 * 60_000).toISOString();
  const earlierIso = new Date(now - 14 * 60_000).toISOString();
  const runningTasks = buildSeededBackgroundTasks(nowIso, earlierIso);
  const liveRun = buildActiveForegroundRun(nowIso);

  seed.runStatusesByRoom.set("room-structured-delivery", [liveRun.runStatus]);
  seed.runtimePresentationEventsByRunStatusId.set(
    liveRun.runStatus.id,
    liveRun.events,
  );

  const runtime = createTestTeamHubRuntime(seed);
  runtime.server.allowUnhandledRoutes();

  runtime.server.on("GET", "/v0/tenants/{tenantId}/room-activity", () => ({
    failed_room_ids: [],
    running_room_ids: ["room-structured-delivery"],
    running_tasks: runningTasks,
  }));

  runtime.server.on(
    "GET",
    "/v0/rooms/{roomId}/background-tasks",
    ({ params }) => ({
      items: runningTasks
        .filter((task) => task.origin_room_id === params.roomId)
        .map((task) => ({
          assignee_agent_id: task.assignee_agent_id,
          created_at: task.started_at,
          id: task.task_id,
          origin_room_id: task.origin_room_id,
          status: task.status,
          summary: task.latest_summary,
          title: task.title,
          work_item_id: task.work_item_id,
        })),
    }),
  );

  runtime.server.on(
    "POST",
    "/v0/decisions/{decisionId}",
    ({ body, params }) => {
      const input = (body ?? {}) as {
        decision?: string;
        expected_version?: number;
      };
      const matchedMessage = [...seed.messagesByRoom.values()]
        .flat()
        .find(
          (message) =>
            message.card &&
            "decision_id" in message.card &&
            message.card.decision_id === params.decisionId,
        );
      if (matchedMessage?.card && "version" in matchedMessage.card) {
        return {
          ...matchedMessage,
          card: {
            ...matchedMessage.card,
            answer: { decision: input.decision ?? "approve" },
            status: input.decision === "deny" ? "denied" : "succeeded",
            version: Number(matchedMessage.card.version ?? 1) + 1,
          },
        };
      }
      return {
        decision_id: params.decisionId,
        status: "succeeded",
      };
    },
  );

  const tenantId = seed.tenant.id;
  const openSseResponses = new Set<http.ServerResponse>();

  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const method = (req.method ?? "GET").toUpperCase();

      if (url.pathname === "/healthz" || url.pathname === "/readyz") {
        res.statusCode = 200;
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.end(JSON.stringify({ ok: true, service: "audit-fixture-teamhub" }));
        return;
      }

      if (
        url.pathname === "/v0/events" ||
        url.pathname.endsWith("/events") ||
        url.pathname.endsWith("/stream")
      ) {
        res.statusCode = 200;
        res.setHeader("content-type", "text/event-stream; charset=utf-8");
        res.setHeader("cache-control", "no-cache");
        res.setHeader("connection", "keep-alive");
        res.write(": connected\n\n");
        openSseResponses.add(res);
        req.on("close", () => {
          openSseResponses.delete(res);
        });
        return;
      }

      if (url.pathname === "/v1/voice-companion/voices") {
        res.statusCode = 200;
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.end(
          JSON.stringify({
            backend: "offline-fixture",
            ready: false,
            voices: [],
          }),
        );
        return;
      }

      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      }
      const rawBody = Buffer.concat(chunks);
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
          for (const item of value) headers.append(key, item);
        } else {
          headers.set(key, value);
        }
      }

      const fetchRequest = new Request(url.toString(), {
        body:
          method === "GET" || method === "HEAD" || rawBody.length === 0
            ? undefined
            : rawBody,
        headers,
        method,
      });

      const response = await runtime.server.fetch(fetchRequest);
      if (response.status === 501) {
        // Return a clean 404 TeamHub envelope for optional endpoints absent
        // from the unit-test seed so React Query degrades gracefully instead
        // of receiving malformed `{ items: [] }` payloads or 5xx errors.
        res.statusCode = 404;
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.end(
          JSON.stringify({
            error: {
              code: "NOT_FOUND",
              message: `Fixture route not registered: ${method} ${url.pathname}`,
            },
          }),
        );
        return;
      }

      res.statusCode = response.status;
      response.headers.forEach((value, key) => {
        if (key.toLowerCase() === "transfer-encoding") return;
        res.setHeader(key, value);
      });
      const responseBuffer = Buffer.from(await response.arrayBuffer());
      res.end(responseBuffer);
    })().catch((error: unknown) => {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader("content-type", "application/json; charset=utf-8");
      }
      res.end(
        JSON.stringify({
          error: {
            code: "AUDIT_FIXTURE_ERROR",
            message: error instanceof Error ? error.message : String(error),
          },
        }),
      );
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const defaultRoutes: readonly string[] = [
    `/t/${tenantId}/rooms/room-product-v0/chat`,
    `/t/${tenantId}/rooms/room-gtm-launch/chat`,
    `/t/${tenantId}/rooms/room-structured-delivery/chat`,
    `/t/${tenantId}/dashboard`,
    `/t/${tenantId}/library`,
    `/t/${tenantId}/briefing`,
    `/t/${tenantId}/studio`,
    `/t/${tenantId}/wiki`,
    `/t/${tenantId}/apps`,
    `/t/${tenantId}/settings/general`,
    `/t/${tenantId}/settings/models`,
    `/t/${tenantId}/settings/computers`,
    `/t/${tenantId}/settings/my-rules`,
    `/t/${tenantId}/settings/shortcuts`,
  ];

  return {
    baseUrl,
    async close() {
      for (const sse of openSseResponses) {
        sse.end();
      }
      openSseResponses.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
    defaultRoutes,
    tenantId,
  };
}
