import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { Ajv, type ValidateFunction } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { runCli } from "./cli.js";
import type { CommandDefinition } from "./command-definition.js";
import {
  commandDefinitions,
  commandSchema,
  findCommand,
} from "./domain-commands.js";
import { routesByToolName } from "./business-routes.js";
import type { TeamHubConfig } from "./config.js";
import { writeCliConfig } from "./test-support/cli-config.js";
import { maybeRespondRoutineEndpoint } from "./test-support/routine-openapi-mock.js";
import {
  commandExamples,
  personalProfileDocument,
  fileExamples,
  magiVerdictFixture,
  optionalAgentDomainMockResponse,
  skillMarkdown,
  rawEvidenceId,
  taskDetail,
} from "./test-support/command-examples.js";
import {
  findOpenAPIPath,
  openAPIContract,
} from "./test-support/openapi-requests.js";
import { mockWikiAgentEndpoint } from "./test-support/wiki-openapi-mocks.js";
import { briefingWavFixtureBytes } from "./test-support/command-examples-briefing.js";
import { maybeRespondSideChatEndpoint } from "./test-support/side-chat-openapi-mock.js";
import { displayText } from "./display-text.js";

const roots: string[] = [];
const verifiedOperations = new Set<string>();
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});
let validateRequest: Awaited<
  ReturnType<typeof openAPIContract>
>["validateRequest"];
let validateResponse: Awaited<
  ReturnType<typeof openAPIContract>
>["validateResponse"];
beforeAll(async () => {
  ({ validateRequest, validateResponse } = await openAPIContract());
});
afterAll(() => {
  console.info(
    `OpenAPI coverage: ${httpCommands.length} HTTP commands, ${fileExamples.length} file scenarios, ${verifiedOperations.size} unique HTTP operations`,
  );
});
const ajvDraft07 = new Ajv({
  allErrors: true,
  strict: false,
  validateFormats: true,
});
(addFormats as unknown as (instance: Ajv) => void)(ajvDraft07);
const ajvDraft2020 = new Ajv2020({
  allErrors: true,
  strict: false,
  validateFormats: true,
});
(addFormats as unknown as (instance: Ajv2020) => void)(ajvDraft2020);

const compiledOutputValidators = new WeakMap<object, ValidateFunction>();

function validateStdoutAgainstSchema(
  outputSchema: object,
  stdoutValue: unknown,
  label: string,
): void {
  const schemaRecord = outputSchema as { $schema?: string };
  const validator =
    typeof schemaRecord.$schema === "string" &&
    schemaRecord.$schema.includes("2020-12")
      ? ajvDraft2020
      : ajvDraft07;
  let check = compiledOutputValidators.get(outputSchema);
  if (!check) {
    check = validator.compile(outputSchema);
    compiledOutputValidators.set(outputSchema, check);
  }
  if (!check(stdoutValue)) {
    throw new Error(
      `${label} stdout failed output_schema Ajv validation: ${validator.errorsText(check.errors)}\n${JSON.stringify(check.errors)}`,
    );
  }
}

/**
 * How each command's HTTP exchange is checked. Every command must have one, so
 * a new command fails here until its check is chosen.
 * route: the shared Agent route table; execute: its own requests;
 * multipart: metadata plus file parts; file: the file scenarios below;
 * connector: the connector-*.test.ts suites; offline: local zero-HTTP commands.
 */
function checkCategory(
  definition: CommandDefinition,
): "route" | "execute" | "multipart" | "file" | "connector" | "offline" {
  if (definition.offline) return "offline";
  if (definition.toolName.startsWith("connector_")) return "connector";
  if (definition.fileRoute) return "file";
  if (["send_message", "send_message_card"].includes(definition.toolName))
    return "multipart";
  return definition.execute || definition.toolName === "create_task"
    ? "execute"
    : "route";
}
const httpCommands = commandDefinitions.filter(
  (definition) =>
    !["connector", "file", "offline"].includes(checkCategory(definition)),
);
const digest = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");
const approval = {
  accepted: true,
  status: "pending_approval",
  creation_approval_request_id: "approval_one",
  message_id: "message_one",
};
const downloadBytes = "original report\n";
const imageBytes = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PzWvWQAAAABJRU5ErkJggg==",
  "base64",
);

const historyMessage = {
  message_id: "message_one",
  inbox_id: "room:room_one",
  author_actor_id: "actor_agent",
  author: "Reviewer",
  author_kind: "agent",
  body: "Contract example",
  segments: [{ type: "text", content: "Contract example" }],
  message_kind: "conversation",
  created_at: "2026-10-10T00:00:00Z",
  context_message_ids: [],
  resource_references: [],
};
const autoReminders = {
  connection_id: "connection_one",
  app_key: "gmail",
  identity_label: "owner@example.test",
  status: "active",
  enabled: false,
};

const computerPermissions = {
  platform: "darwin",
  host: "desktop",
  subjects: [
    {
      subject: "linger",
      permissions: [
        {
          id: "screen_recording",
          state: "not_determined",
          prompt: "available",
          relaunch_required: false,
        },
      ],
    },
  ],
};

async function respond(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const endpoint = url.pathname;
  if (endpoint.endsWith("/messages/read"))
    return Response.json({
      mode: "inbox",
      inbox_id: "room:room_one",
      messages: [{ ...historyMessage, context_messages: [] }],
      has_more: false,
    });
  if (endpoint.endsWith("/messages/commit")) {
    const form = await request.formData();
    const metadata = JSON.parse(displayText(form.get("metadata"))) as {
      segments: { type: string }[];
    };
    return Response.json({
      accepted: true,
      target: { type: "room", id: "room_one" },
      inbox_id: "room:room_one",
      message_id: "message_one",
      resources: metadata.segments.flatMap((segment, index) =>
        segment.type === "text" || segment.type === "reference"
          ? []
          : [
              {
                kind: "document",
                segment_index: index,
                status: "published",
                document_id: `document_${index}`,
                version_id: "version_one",
                name: "report.txt",
              },
            ],
      ),
      duplicate_request: false,
    });
  }
  if (endpoint.endsWith("/tasks/check"))
    return Response.json({ task: taskDetail });
  if (endpoint.endsWith("/tasks/send"))
    return Response.json({
      accepted: true,
      task_id: "task_one",
      status: "running",
      delivery: "steered",
      duplicate_request: false,
    });
  if (endpoint.endsWith("/tasks/stop"))
    return Response.json({
      accepted: true,
      task_id: "task_one",
      status: "canceled",
      duplicate_request: false,
    });
  if (endpoint.endsWith("/tasks/update"))
    return Response.json({
      accepted: true,
      task_id: "task_one",
      state: "waiting",
      wait_reason: "Waiting on CI checks",
      wake_source: "github:pr#42",
      external_links: [
        {
          kind: "pr",
          label: "PR #42",
          url: "https://github.com/example/repo/pull/42",
          status: "open",
        },
      ],
      duplicate_request: false,
    });
  if (endpoint.endsWith("/messages/search"))
    return Response.json({ messages: [historyMessage], has_more: false });
  const sideChatResponse = maybeRespondSideChatEndpoint(endpoint);
  if (sideChatResponse) return sideChatResponse;
  if (endpoint.endsWith("/api/agent/v1/tasks"))
    return Response.json({
      accepted: true,
      task_id: "task_one",
      status: "running",
      duplicate_request: false,
    });
  if (endpoint.endsWith("/creation-approval-requests"))
    return Response.json(approval);
  if (endpoint.endsWith("/direct-messages"))
    return Response.json({
      accepted: true,
      inbox_id: "room:room_one",
      message_ids: ["message_one", "message_two"],
      room_created: true,
      duplicate_request: false,
    });
  if (endpoint.endsWith("/room-handoffs"))
    return Response.json({
      accepted: true,
      inbox_id: "room:room_two",
      handoff_id: "message_handoff",
      duplicate_request: false,
    });
  if (endpoint.endsWith("/emoji-reactions"))
    return Response.json({
      accepted: true,
      message_id: "message_one",
      emoji: "tada",
    });
  if (endpoint.endsWith("/user-questions"))
    return Response.json({
      interaction_id: "interaction_one",
      message_id: "message_one",
      status: "pending",
    });
  if (endpoint.endsWith("/presentation-sequences"))
    return Response.json({
      accepted: true,
      inbox_id: "room:room_one",
      sequence_id: "sequence_one",
      duplicate_request: false,
    });
  if (endpoint.endsWith("/room-members/add"))
    return Response.json({
      room_id: "room_one",
      actor_id: "actor_agent",
      added: true,
    });
  if (endpoint.endsWith("/room-members/query"))
    return Response.json({
      inbox_id: "room:room_one",
      room_id: "room_one",
      membership_revision: 2,
      members: [],
    });
  if (endpoint.endsWith("/team-md/query"))
    return Response.json({
      room_id: "room_one",
      published: true,
      raw_markdown: "# Protocol",
      revision: 2,
      updated_at: "2026-10-12T00:00:00Z",
    });
  if (endpoint.endsWith("/team-md"))
    return Response.json({
      created: true,
      room_id: "room_one",
      revision: 1,
      notified_actor_ids: ["actor_agent"],
      message_id: "message_one",
    });
  if (endpoint.endsWith("/available-agents"))
    return Response.json({ agents: [] });
  if (endpoint.endsWith("/agents/templates"))
    return Response.json({
      items: [
        {
          id: "pr-review",
          name: "PR Review Partner",
          category: "coding",
          description: "Reviews pull requests for correctness and security.",
          avatar_key: "avatar-01",
          prompt: "Review pull requests carefully.",
          recommended_skills: ["code-review"],
          required_connectors: ["github"],
          preset_schedules: [
            {
              id: "pr-digest",
              name: "Daily PR digest",
              schedule: "Weekdays 09:30",
              prompt: "Summarize open PRs.",
              enabled: false,
            },
          ],
          report_first_rules: ["Summarize findings before pushing changes."],
          starter_default: false,
        },
      ],
    });
  if (endpoint.endsWith("/agents/get"))
    return Response.json({
      actor_id: "actor_agent",
      name: "Reviewer",
      description: "Reviews evidence.",
      prompt: "Check evidence.",
    });
  if (endpoint.endsWith("/agents"))
    return Response.json({
      status: "applied",
      actor_id: "actor_agent",
      room_id: "room_one",
    });
  if (endpoint.endsWith("/agents/updates"))
    return Response.json({
      status: "confirmation_pending",
      room_id: "room_one",
      message_id: "message_one",
      interaction_id: "interaction_one",
    });
  if (endpoint.endsWith("/routines/deletion"))
    return Response.json({ deleted: true, routine_id: "routine_one" });
  if (endpoint.includes("/webhooks")) {
    const webhookEndpoint = {
      id: "wh_0123456789abcdef0123456789abcdef",
      tenant_id: "tenant_one",
      owner_actor_id: "actor_human",
      name: "GitHub PRs",
      ingest_path: "/hooks/v1/wh_0123456789abcdef0123456789abcdef",
      adapter: "github",
      secret_epoch: 1,
      filters: {
        where: [{ path: "action", op: "eq", value: "opened" }],
        pick: ["action"],
        subject_from: "repository.full_name",
      },
      rate_limit_per_hour: 200,
      enabled: !endpoint.endsWith("/updates"),
      created_by_actor_id: "actor_agent",
      created_at: "2026-10-27T00:00:00Z",
      updated_at: "2026-10-27T00:00:00Z",
    };
    if (endpoint.endsWith("/api/agent/v1/webhooks")) {
      return Response.json(
        {
          endpoint: webhookEndpoint,
          secret: "whsec_0123456789abcdef0123456789abcdef",
        },
        { status: 201 },
      );
    }
    if (endpoint.endsWith("/webhooks/rotate-secret")) {
      return Response.json({
        endpoint: { ...webhookEndpoint, secret_epoch: 2 },
        secret: "whsec_fedcba9876543210fedcba9876543210",
      });
    }
    if (endpoint.endsWith("/webhooks/query")) {
      return Response.json({ items: [webhookEndpoint] });
    }
    if (endpoint.endsWith("/webhooks/deliveries")) {
      return Response.json({
        items: [
          {
            id: "whd_0123456789abcdef0123456789abcdef",
            webhook_id: webhookEndpoint.id,
            adapter: "github",
            event_type: "pull_request",
            subject_key: "oldwinter/linger#42",
            status: "accepted",
            http_status: 202,
            payload_summary: { action: "opened" },
            received_at: "2026-10-27T00:05:00Z",
          },
        ],
      });
    }
    if (endpoint.endsWith("/webhooks/check")) {
      return Response.json({
        webhook_id: webhookEndpoint.id,
        webhook_name: webhookEndpoint.name,
        adapter: webhookEndpoint.adapter,
        enabled: true,
        mode: "deliveries",
        total_count: 1,
        matched_count: 1,
        unmatched_count: 0,
        indeterminate_count: 0,
        items: [
          {
            delivery_id: "whd_0123456789abcdef0123456789abcdef",
            original_status: "accepted",
            received_at: "2026-10-27T00:05:00Z",
            matched: true,
            indeterminate: false,
            failed_rules: [],
            subject_key: "oldwinter/linger",
            picked_preview: { action: "opened" },
          },
        ],
      });
    }
    if (endpoint.endsWith("/webhooks/deletion")) {
      return Response.json({ deleted: true, webhook_id: webhookEndpoint.id });
    }
    return Response.json(webhookEndpoint);
  }
  if (endpoint.includes("/external-channels/")) {
    const asker = {
      id: "eask_0123456789abcdef0123456789abcdef",
      tenant_id: "tenant_one",
      agent_actor_id: "actor_agent",
      provider: "slack",
      workspace_id: "T012345",
      external_user_id: "U99999",
      display_name: "Alice",
      granted_by_actor_id: "actor_human",
      status: endpoint.endsWith("/askers/revoke") ? "revoked" : "active",
      created_at: "2026-10-27T00:00:00Z",
      updated_at: "2026-10-27T00:00:00Z",
    };
    const binding = {
      id: "echb_0123456789abcdef0123456789abcdef",
      tenant_id: "tenant_one",
      agent_actor_id: "actor_agent",
      provider: "slack",
      workspace_id: "T012345",
      workspace_name: "Acme",
      external_bot_id: "UBOT01",
      external_bot_handle: "codebot",
      owner_external_user_id: "UOWNER01",
      relay_route_id: "ecrt_0123456789abcdef0123456789abcdef",
      credentials: {
        has_signing_secret: true,
        has_bot_token: false,
        has_config_refresh_token: false,
      },
      mirror_owner_replies: true,
      enabled: true,
      created_by_actor_id: "actor_human",
      created_at: "2026-10-27T00:00:00Z",
      updated_at: "2026-10-27T00:00:00Z",
    };
    const link = {
      id: "ecl_0123456789abcdef0123456789abcdef",
      tenant_id: "tenant_one",
      agent_actor_id: "actor_agent",
      provider: "slack",
      workspace_id: "T012345",
      channel_id: "C001",
      thread_id: "1750000000.000100",
      room_id: "room_one",
      trigger_external_user_id: "U99999",
      trigger_display_name: "Alice",
      triggered_by_owner: false,
      external_url: "https://acme.slack.com/archives/C001/p1750000000000100",
      deep_link: {
        label: "Open in Linger",
        url: "http://localhost:3000/t/tenant_one/rooms/room_one/chat",
      },
      ...(endpoint.endsWith("/threads/leave")
        ? { muted_at: "2026-10-27T00:10:00Z" }
        : {}),
      created_at: "2026-10-27T00:00:00Z",
      updated_at: "2026-10-27T00:00:00Z",
    };
    if (endpoint.endsWith("/askers/query")) {
      return Response.json({
        items: [asker],
        active_count: 1,
        max_active: 200,
      });
    }
    if (endpoint.endsWith("/askers/allow")) {
      return Response.json(asker, { status: 201 });
    }
    if (endpoint.endsWith("/askers/revoke")) {
      return Response.json(asker);
    }
    if (endpoint.endsWith("/bindings/query")) {
      return Response.json({ items: [binding] });
    }
    if (endpoint.endsWith("/bindings")) {
      return Response.json(binding, { status: 201 });
    }
    if (endpoint.endsWith("/bindings/deletion")) {
      return new Response(null, { status: 204 });
    }
    if (endpoint.endsWith("/threads/query")) {
      return Response.json({ items: [link] });
    }
    if (/\/threads\/(leave|bind-work-item)$/.test(endpoint)) {
      return Response.json(link);
    }
    if (endpoint.endsWith("/replies/prepare")) {
      return Response.json({
        link_id: link.id,
        provider: "slack",
        workspace_id: "T012345",
        channel_id: "C001",
        thread_id: "1750000000.000100",
        body: "Checks are green.\n\n[Open in Linger](http://localhost:3000/t/tenant_one/rooms/room_one/chat)\n\nasked by Alice via CodeBot",
        attribution_applied: true,
        attribution_footer: "asked by Alice via CodeBot",
        deep_link: link.deep_link,
        skipped_mirror_policy: false,
      });
    }
  }
  const routineResponse = maybeRespondRoutineEndpoint(endpoint);
  if (routineResponse) return routineResponse;
  if (endpoint.endsWith("/documents"))
    return Response.json({
      document_id: "document_one",
      revision_id: "revision_one",
      status: "created",
      replayed: false,
    });
  if (endpoint.endsWith("/document-semantic-mutations"))
    return Response.json({
      semantic_mutation_id: "mutation_one",
      status: "applied",
      revision_id: "revision_two",
      history_entry_id: "history_one",
      replayed: false,
    });
  if (endpoint.endsWith("/document-comments/thread"))
    return Response.json({
      thread_id: "thread_one",
      selection: {
        quoted_text: "Evidence",
        context_before: "",
        context_after: "",
      },
      comments: [],
    });
  if (endpoint.endsWith("/document-comments/replies"))
    return Response.json({
      thread_id: "thread_one",
      comment_id: "comment_two",
      replayed: false,
    });
  if (endpoint.endsWith("/document-comments/text-replacements"))
    return Response.json({
      thread_id: "thread_one",
      status: "applied",
      replayed: false,
      observation: "Text replaced.",
    });
  if (endpoint.endsWith("/computer/browser-connection"))
    return Response.json({
      status: "connection_requested",
      room_id: "room_one",
      message_id: "message_card",
      interaction_id: "interaction_one",
    });
  if (endpoint.endsWith("/computer/secure-form"))
    return Response.json({
      status: "secure_form_requested",
      room_id: "room_one",
      message_id: "message_card",
      interaction_id: "interaction_one",
    });
  if (endpoint.endsWith("/computer/herdr/ask"))
    return Response.json({
      status: "asked",
      computer_id: "computer_one",
      room_id: "room_one",
      message_id: "message_card",
      interaction_id: "interaction_one",
    });
  if (endpoint.endsWith("/computer/herdr-core/ask"))
    return Response.json({
      status: "asked",
      computer_id: "computer_one",
      room_id: "room_one",
      message_id: "message_card",
      interaction_id: "interaction_one",
    });
  if (endpoint.endsWith("/computer/herdr-core/call")) {
    const body = (await request.json()) as { tool_name?: string };
    return Response.json({
      computer_id: "computer_one",
      tool_name: body.tool_name ?? "status",
      result: { ok: true },
    });
  }
  if (endpoint.endsWith("/computer/permissions/status"))
    return Response.json({
      computer_id: "computer_one",
      permissions: computerPermissions,
    });
  if (endpoint.endsWith("/computer/permissions/request"))
    return Response.json({
      status: "permission_requested",
      computer_id: "computer_one",
      permissions: computerPermissions,
      room_id: "room_one",
      message_id: "message_card",
      interaction_id: "interaction_one",
    });
  if (endpoint.endsWith("/apps/account"))
    return Response.json({
      status: "ready",
      account: {
        connection_id: "connection_one",
        app_key: "notion",
        display_name: "Notion",
        identity_label: "owner@example.test",
      },
    });
  if (endpoint.endsWith("/apps/connections"))
    return Response.json({ connections: [] });
  if (endpoint.endsWith("/apps/auto-reminders/list"))
    return Response.json({ connections: [autoReminders] });
  if (endpoint.endsWith("/apps/auto-reminders/set"))
    return Response.json(autoReminders);
  if (endpoint.endsWith("/apps/confirmations/withdraw"))
    return Response.json({
      status: "withdrawn",
      interaction_id: "decision_one",
    });
  if (endpoint.endsWith("/proactive/acts"))
    return Response.json({
      work_item_id: "workitem_one",
      strength: "create",
      replay: false,
    });
  if (endpoint.endsWith("/proactive/subscriptions/list"))
    return Response.json({
      items: [
        {
          id: "tsub_0123456789abcdef0123456789abcdef",
          tenant_id: "tenant_one",
          owner_actor_id: "actor_owner",
          task_id: "workitem_one",
          source_type: "mail",
          normalized_source_key: "connection_one:thread_1",
          display_label: "connection_one:thread_1",
          status: "active",
          created_by_actor_id: "actor_agent",
          created_at: "2026-11-27T08:00:00Z",
        },
      ],
    });
  if (endpoint.endsWith("/proactive/subscriptions/drop"))
    return Response.json({
      subscription: {
        id: "tsub_0123456789abcdef0123456789abcdef",
        tenant_id: "tenant_one",
        owner_actor_id: "actor_owner",
        task_id: "workitem_one",
        source_type: "mail",
        normalized_source_key: "connection_one:thread_1",
        display_label: "connection_one:thread_1",
        status: "dropped",
        created_by_actor_id: "actor_agent",
        created_at: "2026-11-27T08:00:00Z",
        dropped_at: "2026-11-27T09:00:00Z",
        dropped_by_kind: "another_me",
        dropped_by_actor_id: "actor_agent",
        drop_reason: "Thread concluded",
      },
      replay: false,
    });
  if (endpoint.endsWith("/proactive/shadow-divergences"))
    return Response.json({
      id: "psd_0123456789abcdef0123456789abcdef",
      rule_id: "pr_0123456789abcdef0123456789abcdef",
      guideline_version: 2,
      matter: "AWS invoice",
      shadow_action: "track",
      taken_action: "notify",
      created_at: "2026-11-01T08:00:00Z",
    });
  if (endpoint.endsWith("/apps/tools/search"))
    return Response.json({ tools: [] });
  if (endpoint.endsWith("/apps/tools/execute"))
    return Response.json({ data: { found: true } });
  if (endpoint.endsWith("/skills/packages"))
    return Response.json(
      {
        skill_id: "skill_one",
        name: "release-check",
        manifest_version: "1",
        binding_version: 1,
        replayed: false,
      },
      { status: 201 },
    );
  if (endpoint.endsWith("/personal-profile/query"))
    return Response.json({
      current: {
        revision_id: "personal_profile_revision_one",
        profile: personalProfileDocument,
        markdown: "# Owner",
        created_at: "2026-10-23T00:00:00Z",
      },
    });
  if (endpoint.endsWith("/personal-profile/builds"))
    return Response.json({ building_since: "2026-10-23T00:00:00Z" });
  if (endpoint.endsWith("/personal-profile/revisions"))
    return Response.json({
      revision_id: "personal_profile_revision_two",
      created_at: "2026-10-23T00:00:00Z",
    });
  if (/\/account-profile\/(query|updates)$/u.test(endpoint))
    return Response.json({ name: "Alice", bio: "", organization: "Acme" });
  if (endpoint.endsWith("/meetings/list"))
    return Response.json({
      items: [
        {
          capture_id: "capture_one",
          title: "Founder sync",
          date: "2026-10-23",
          started_at: "2026-10-23T02:00:00Z",
          summary_ready: false,
          summary_status: "unavailable",
          can_regenerate: true,
        },
      ],
    });
  if (endpoint.endsWith("/meetings/regenerate"))
    return Response.json({
      capture_id: "capture_one",
      summary_status: "pending",
    });
  if (endpoint.endsWith("/tracking-items/list"))
    return Response.json({ items: [], next_cursor: "" });
  if (/\/tracking-items\/(add|update|done)$/u.test(endpoint))
    return Response.json({
      id: "ti_00000000000000000000000000000001",
      kind: "todo",
      content: "Send pricing",
      due_at: null,
      due_text: "next week",
      source_ref: "message_one",
      source_date: "2026-10-23",
      source_timezone: "Asia/Shanghai",
      status: "open",
      created_at: "2026-10-23T00:00:00Z",
      updated_at: "2026-10-23T00:00:00Z",
      revision: 1,
      routines: [],
    });
  if (endpoint.endsWith("/knowledge/search"))
    return Response.json({
      schemaVersion: 2,
      indexedAt: null,
      status: "empty",
      items: [],
      summaries: [],
      page: 1,
      gaps: [{ code: "no_matches" }],
    });
  if (endpoint.endsWith("/knowledge/read"))
    return Response.json({
      schemaVersion: 1,
      evidenceId: rawEvidenceId,
      title: "Report",
      source: { kind: "raw", ref: "report" },
      complete: false,
      directory: [],
      sections: [],
      missingSections: ["summary"],
    });
  if (endpoint.endsWith("/assets") && request.method === "POST")
    return Response.json({
      asset_id: "asset_one",
      media_type: "image/png",
      size_bytes: imageBytes.length,
      sha256: digest(imageBytes),
      replayed: false,
    });
  if (endpoint.endsWith("/assets/asset_one/content"))
    return new Response(imageBytes, {
      headers: {
        "content-type": "application/octet-stream",
        "x-content-sha256": digest(imageBytes),
        "x-document-filename": Buffer.from("card.png").toString("base64url"),
      },
    });
  if (endpoint.endsWith("/assets/asset_file/content"))
    return new Response(downloadBytes, {
      headers: {
        "content-type": "application/octet-stream",
        "x-content-sha256": digest(downloadBytes),
        "x-document-filename":
          Buffer.from("proposal.pdf").toString("base64url"),
      },
    });
  if (url.searchParams.get("format") === "blocks")
    return new Response(
      JSON.stringify({
        blocks: [
          {
            id: "block_card",
            type: "image",
            props: { url: "document-asset:asset_one" },
          },
          {
            id: "block_file",
            type: "file",
            props: { url: "document-asset:asset_file", name: "proposal.pdf" },
          },
        ],
      }),
      {
        headers: {
          "content-type": "application/octet-stream",
          "x-content-sha256": digest("blocks"),
          "x-document-version-id": "version_one",
          "x-document-filename":
            Buffer.from("blocks.json").toString("base64url"),
          "x-document-read-only": "true",
          "x-document-id": "document_one",
        },
      },
    );
  if (endpoint.endsWith("/content"))
    return new Response(downloadBytes, {
      headers: {
        "content-type": "application/octet-stream",
        "x-content-sha256": digest(downloadBytes),
        "x-document-version-id": "version_one",
        "x-document-filename": Buffer.from(
          url.searchParams.has("format") ? "download.html" : "download.txt",
        ).toString("base64url"),
        "x-document-read-only": String(url.searchParams.has("format")),
        "x-document-id": "document_one",
      },
    });
  if (endpoint === "/api/agent/v1/files" && request.method === "GET")
    return Response.json({ files: [] });
  if (endpoint.endsWith("/body"))
    return Response.json({
      document_id: "document_one",
      revision_id: "revision_two",
      history_entry_id: "history_one",
      sha256: digest(new Uint8Array(await request.arrayBuffer())),
      replayed: false,
    });
  if (endpoint.endsWith("/web/search"))
    return Response.json({
      results: [
        {
          title: "Rust 2026",
          url: "https://blog.rust-lang.org/2026",
          snippet: "The edition ships.",
        },
      ],
    });
  if (endpoint.endsWith("/web/open"))
    return Response.json({
      url: "https://example.com/page",
      title: "Page",
      markdown: "# Page",
      truncated: false,
    });
  if (endpoint.endsWith("/web/backends/query"))
    return Response.json({
      default_search: "tavily",
      default_open: "direct",
      allow_provider_open: false,
      can_save_keys: true,
      backends: [
        {
          id: "tavily",
          name: "Tavily",
          description: "The real-time search engine for AI agents.",
          tier: "key",
          tier_text: "API key required.",
          commands: ["search", "open"],
          filters: ["recency", "site"],
          max_limit: 20,
          max_sites: 10,
          keyless: false,
          official_key_check: true,
          status: "ready",
          key_state: "verified",
          quota: { from: "unavailable", reason: "not_reported" },
        },
      ],
    });
  if (endpoint === "/api/agent/v1/mcp-servers" && request.method === "GET")
    return Response.json({
      inherit_shared_mcps: true,
      servers: [
        {
          mcp_server_id: "mcp_srv_one",
          agent_actor_id: "actor_agent",
          scope: "agent",
          name: "github-mcp",
          transport: "streamable_http",
          url: "https://mcp.github.example/v1",
          args: [],
          allowed_tools: [],
          enabled: true,
          auth_configured: true,
          secret_previews: [
            {
              kind: "header",
              key: "Authorization",
              masked_preview: "Bear***1234",
            },
          ],
          created_at: "2026-12-01T00:00:00Z",
          updated_at: "2026-12-01T00:00:00Z",
        },
      ],
    });
  if (endpoint === "/api/agent/v1/agents/dispatch" && request.method === "POST")
    return Response.json({
      accepted: true,
      mode: "direct",
      agent_id: "actor_specialist",
      room_id: "room_direct_specialist",
      message_id: "message_dispatch_1",
      duplicate_request: false,
    });
  if (
    endpoint === "/api/agent/v1/look-around/config" &&
    (request.method === "GET" || request.method === "PATCH")
  )
    return Response.json({
      agent_actor_id: "actor_agent",
      enabled: true,
      cadence_preset: "weekdays_4h",
      interval_hours: 4,
      weekdays_only: true,
      active_hours_start: 8,
      active_hours_end: 20,
      timezone: "UTC",
      max_duration_sec: 600,
      max_active_suggestions: 5,
      featured_suggestions_limit: 3,
      consecutive_failures: 0,
      scope_repos: ["oldwinter/linger"],
      scope_channels: [],
      policy_mode: "read_only_sweep",
      last_status: "idle",
    });
  if (endpoint === "/api/agent/v1/look-around/run" && request.method === "POST")
    return Response.json(
      {
        run_id: "lookaround_run_one",
        status: "queued",
        policy_mode: "read_only_sweep",
        triggered_at: "2026-12-04T09:00:00Z",
        config: {
          agent_actor_id: "actor_specialist",
          enabled: true,
          cadence_preset: "weekdays_4h",
          interval_hours: 4,
          weekdays_only: true,
          active_hours_start: 8,
          active_hours_end: 20,
          timezone: "UTC",
          max_duration_sec: 600,
          max_active_suggestions: 5,
          featured_suggestions_limit: 3,
          consecutive_failures: 0,
          scope_repos: ["oldwinter/linger"],
          scope_channels: [],
          policy_mode: "read_only_sweep",
          last_status: "queued",
        },
      },
      { status: 202 },
    );
  if (
    endpoint === "/api/agent/v1/look-around/suggestions" &&
    request.method === "GET"
  )
    return Response.json({
      items: [
        {
          id: "suggestion_one",
          agent_actor_id: "actor_agent",
          title: "Review stalled PR #252",
          summary: "PR has been open for 3 days with passing CI.",
          rationale: "",
          category: "pr_review",
          priority: "high",
          dedupe_key: "pr:252",
          source_url: "https://github.com/oldwinter/linger/pull/252",
          status: "open",
          created_at: "2026-12-04T08:00:00Z",
          updated_at: "2026-12-04T08:00:00Z",
        },
      ],
      active_count: 1,
      max_active_suggestions: 5,
      featured_suggestions_limit: 3,
    });
  if (
    endpoint === "/api/agent/v1/look-around/suggestions" &&
    request.method === "POST"
  )
    return Response.json({
      outcome: "created",
      suggestion: {
        id: "suggestion_one",
        agent_actor_id: "actor_agent",
        title: "Review stalled PR #252",
        summary: "PR has been open for 3 days with passing CI.",
        rationale: "",
        category: "pr_review",
        priority: "high",
        dedupe_key: "pr:252",
        source_url: "https://github.com/oldwinter/linger/pull/252",
        status: "open",
        created_at: "2026-12-04T08:00:00Z",
        updated_at: "2026-12-04T08:00:00Z",
      },
      active_count: 1,
      max_active_suggestions: 5,
    });
  if (endpoint === "/api/agent/v1/agents/avatars/query")
    return Response.json({
      agents: [
        {
          actor_id: "actor_anotherme",
          name: "Linger",
          agent_type: "anotherme",
          avatar_key: "figure:panther:3B6969",
          kind: "figure",
          figure: "panther",
          color: "#3B6969",
          has_avatar_image: false,
        },
        {
          actor_id: "actor_specialist",
          name: "Scout",
          agent_type: "general",
          avatar_key: "figure:fox:356B70",
          kind: "figure",
          figure: "fox",
          color: "#356B70",
          has_avatar_image: false,
        },
      ],
      available_figures: [
        { name: "panther", default_color: "#3B6969" },
        { name: "fox", default_color: "#356B70" },
      ],
    });
  if (endpoint === "/api/agent/v1/agents/avatar")
    return Response.json({
      status: "applied",
      agent: {
        actor_id: "actor_specialist",
        name: "Scout",
        agent_type: "general",
        avatar_key: "figure:fox:356B70",
        kind: "figure",
        figure: "fox",
        color: "#356B70",
        has_avatar_image: false,
      },
    });
  if (endpoint === "/api/agent/v1/agents/package/export")
    return new Response(Uint8Array.from([0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0]), {
      status: 200,
      headers: {
        "content-type": "application/zip",
        "content-disposition":
          'attachment; filename="reviewer.linger-agent.zip"',
        "x-linger-package-sha256": digest(
          Uint8Array.from([0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0]),
        ),
      },
    });
  if (endpoint === "/api/agent/v1/agents/package/import")
    return Response.json({
      dry_run: true,
      blocked: false,
      manifest: {
        schema_version: "1.0",
        package_kind: "linger-agent",
        name: "Release Guardian",
        description: "Checks release readiness.",
        has_memory: true,
        memory_files: [],
        skills: ["release-check"],
        schedules_count: 1,
        mcp_servers_count: 1,
      },
      plan: {
        comes: [
          {
            kind: "agent",
            name: "Release Guardian",
            detail: "Checks release readiness.",
          },
          {
            kind: "soul",
            name: "SOUL.md",
            detail: "120 characters of Agent instructions",
          },
        ],
        stripped: [
          {
            kind: "mcp_stdio",
            name: "local-shell",
            reason: "Local command (stdio) MCP server stripped.",
          },
        ],
        warnings: [
          "1 schedule(s) will be imported disabled by default; review and enable them manually.",
        ],
        required_connectors: ["github"],
      },
      findings: [],
    });
  const wikiResponse = await mockWikiAgentEndpoint(endpoint, request, digest);
  if (wikiResponse) return wikiResponse;
  if (endpoint === "/api/agent/v1/privacy/status") {
    return Response.json({
      computer_id: "lc_one",
      online: true,
      policy: {
        mode: "standard",
        block_categories: ["credential"],
        max_high_risk_before_block: 3,
        local_classifier_enabled: true,
      },
      glossary_count: 2,
      pending_decision_count: 0,
      session_audit: {
        total_requests: 12,
        pseudonymized_count: 4,
        blocked_count: 0,
        allowed_count: 8,
        total_masked: 5,
        total_rehydrated: 5,
      },
    });
  }
  if (
    endpoint === "/api/agent/v1/privacy/savings" ||
    endpoint === "/api/agent/v1/privacy/savings/reference-model"
  ) {
    return Response.json({
      computer_id: "lc_one",
      month_key: "2026-12",
      reference_model_id: "claude-sonnet-4-5",
      month_saved_usd: 14.5,
      total_saved_tokens: 420000,
      local_offload_ratio_pct: 62.5,
      month_cloud_spent_usd: 8.2,
      total_local_calls: 50,
      total_cloud_calls: 30,
      total_escalated_calls: 5,
      pricing_models: [
        {
          model_id: "claude-sonnet-4-5",
          display_name: "Claude Sonnet 4.5",
          input_usd_per_million: 3,
          output_usd_per_million: 15,
        },
      ],
    });
  }
  if (endpoint === "/api/agent/v1/privacy/policy") {
    return Response.json({
      applied: true,
      computer_id: "lc_one",
      policy: {
        mode: "strict",
        block_categories: ["credential"],
        max_high_risk_before_block: 3,
        local_classifier_enabled: true,
      },
    });
  }
  if (endpoint === "/api/agent/v1/privacy/glossary/add") {
    return Response.json({
      added: true,
      computer_id: "lc_one",
      glossary_count: 3,
    });
  }
  if (
    endpoint === "/api/agent/v1/privacy/glossary/remove" ||
    endpoint === "/api/agent/v1/privacy/glossary/clear"
  ) {
    return Response.json({
      status: "pending_confirmation",
      approval_request_id: "dec_priv_1",
      room_id: "room_one",
      message_id: "msg_priv_1",
      expires_at: "2026-12-08T15:00:00Z",
      action_code: "privacy.glossary.remove_or_clear",
      action_summary: "Update protected glossary",
    });
  }
  if (endpoint === "/api/agent/v1/privacy/vault/clear") {
    return Response.json({
      status: "pending_confirmation",
      approval_request_id: "dec_vault_1",
      room_id: "room_one",
      message_id: "msg_vault_1",
      expires_at: "2026-12-08T15:00:00Z",
      action_code: "privacy.vault.clear",
      action_summary: "Purge session vault",
    });
  }
  if (endpoint === "/api/agent/v1/models/status") {
    return Response.json({
      computer_id: "lc_one",
      online: true,
      available: true,
      mode: "local",
      runtime: "pi",
      runtime_model: "localmodels/qwen3-4b:Q4_K_M",
      direct_pi: true,
      byok_configured: false,
      byok_key_saved: false,
      loaded_models: ["qwen3-4b:Q4_K_M"],
      downloaded_count: 2,
      free_memory_gb: 11.5,
      total_memory_gb: 24,
      disk_free_gb: 140.2,
      multimodal: {
        image_ready: true,
        video_ready: false,
        exclusive_active: false,
      },
      kit_state: "up_to_date",
    });
  }
  if (endpoint === "/api/agent/v1/models/list") {
    return Response.json({
      computer_id: "lc_one",
      online: true,
      state_filter: "active",
      total_count: 1,
      returned_count: 1,
      models: [
        {
          id: "qwen3-4b:Q4_K_M",
          display_name: "Qwen3 4B",
          state: "loaded",
          quantization: "Q4_K_M",
          size_gb: 2.6,
          context_length: 32768,
          fit_status: "fits",
          engine: "llama.cpp",
          active_agents_count: 1,
        },
      ],
    });
  }
  if (endpoint === "/api/agent/v1/models/refresh") {
    return Response.json({
      computer_id: "lc_one",
      accepted: true,
      action: "refresh",
    });
  }
  if (
    endpoint === "/api/agent/v1/models/load" ||
    endpoint === "/api/agent/v1/models/unload" ||
    endpoint === "/api/agent/v1/models/cancel"
  ) {
    const action = endpoint.split("/").pop()!;
    return Response.json({
      applied: true,
      computer_id: "lc_one",
      model_id: "qwen3-4b:Q4_K_M",
      action,
    });
  }
  if (endpoint === "/api/agent/v1/models/download") {
    return Response.json({
      status: "pending_confirmation",
      approval_request_id: "dec_dl_1",
      room_id: "room_one",
      message_id: "msg_dl_1",
      expires_at: "2026-12-08T15:00:00Z",
      action_code: "models.download",
      action_summary: "Download qwen3-4b:Q4_K_M",
    });
  }
  if (endpoint === "/api/agent/v1/models/remove") {
    return Response.json({
      status: "pending_confirmation",
      approval_request_id: "dec_rm_1",
      room_id: "room_one",
      message_id: "msg_rm_1",
      expires_at: "2026-12-08T15:00:00Z",
      action_code: "models.remove",
      action_summary: "Remove qwen3-4b:Q4_K_M",
    });
  }
  if (
    endpoint === "/api/agent/v1/models/mirror" ||
    endpoint === "/api/agent/v1/models/mirror/redetect"
  ) {
    return Response.json({
      computer_id: "lc_one",
      online: true,
      preference: request.method === "PUT" ? "cn" : "auto",
      env_forced: false,
      effective_region: "cn",
      method: "probe",
    });
  }
  if (endpoint === "/api/agent/v1/models/kit/status") {
    return Response.json({
      computer_id: "lc_one",
      online: true,
      supported: true,
      state: "up_to_date",
      current_version: "1.2.0",
      channel: "stable",
    });
  }
  if (endpoint === "/api/agent/v1/models/kit/apply") {
    return Response.json({
      status: "pending_confirmation",
      approval_request_id: "dec_kit_1",
      room_id: "room_one",
      message_id: "msg_kit_1",
      expires_at: "2026-12-08T15:00:00Z",
      action_code: "models.kit.apply",
      action_summary: "Apply local models kit update",
    });
  }
  if (endpoint === "/api/agent/v1/models/switch") {
    return Response.json({
      status: "pending_confirmation",
      approval_request_id: "dec_sw_1",
      room_id: "room_one",
      message_id: "msg_sw_1",
      expires_at: "2026-12-08T15:00:00Z",
      action_code: "models.source.switch",
      action_summary: "Switch model source",
    });
  }
  if (endpoint === "/api/agent/v1/models/byok/list") {
    return Response.json({
      computer_id: "lc_one",
      url: "https://api.openai.com/v1/models",
      total: 1,
      truncated: false,
      models: [{ id: "gpt-4.1-mini", context_window: 128000 }],
    });
  }
  if (endpoint === "/api/agent/v1/models/byok/test") {
    return Response.json({
      computer_id: "lc_one",
      ok: true,
      protocol: "openai-chat",
      url: "https://api.openai.com/v1/chat/completions",
      model_id: "gpt-4.1-mini",
      context_window: 128000,
    });
  }
  if (endpoint === "/api/agent/v1/models/magpie/status") {
    return Response.json({
      computer_id: "lc_one",
      online: true,
      supported: true,
      running: true,
      active_takeover: false,
      port: 11435,
      fallback_policy: "local_omlx",
      airlock_active: true,
      model_count: 1,
      probe_code: "ready",
      default_model_id: "qwen3-4b:Q4_K_M",
      runtimes: ["claude", "codex"],
    });
  }
  if (endpoint === "/api/agent/v1/models/magpie/models") {
    return Response.json({
      computer_id: "lc_one",
      total: 1,
      truncated: false,
      models: [
        {
          id: "qwen3-4b:Q4_K_M",
          display_name: "Qwen3 4B",
          owned_by: "localmodels",
          reasoning: true,
          context_window: 32768,
          is_local_hint: true,
          local_backend: "omlx",
        },
      ],
    });
  }
  if (endpoint === "/api/agent/v1/models/magpie/takeover") {
    return Response.json({
      status: "pending_confirmation",
      approval_request_id: "dec_mp_1",
      room_id: "room_one",
      message_id: "msg_mp_1",
      expires_at: "2026-12-08T15:00:00Z",
      action_code: "models.magpie.takeover",
      action_summary: "Enable Magpie gateway takeover",
    });
  }
  if (endpoint === "/api/agent/v1/models/magpie/restore") {
    return Response.json({
      status: "pending_confirmation",
      approval_request_id: "dec_mp_2",
      room_id: "room_one",
      message_id: "msg_mp_2",
      expires_at: "2026-12-08T15:00:00Z",
      action_code: "models.magpie.restore",
      action_summary: "Restore runtime configs after Magpie takeover",
    });
  }
  if (endpoint === "/api/agent/v1/models/accel") {
    return Response.json({
      computer_id: "lc_one",
      online: true,
      enabled: true,
      detected_backend: "metal",
      effective_backend: "metal",
      device_label: "Apple Silicon",
      available_providers: ["metal", "coreml", "cpu"],
      voice_use_gpu_synced: true,
    });
  }
  if (endpoint === "/api/agent/v1/models/multimodal") {
    return Response.json({
      computer_id: "lc_one",
      online: true,
      available: true,
      onnx_resident_bytes: 134217728,
      audio_resident_bytes: 67108864,
      engines: [
        {
          id: "sherpa-onnx",
          name: "Sherpa-ONNX",
          kind: "engine",
          modality: "audio",
          state: "installed",
          installed: true,
          supported: true,
        },
      ],
      models: [
        {
          id: "lx-kokoro-v1.1-multi",
          name: "Kokoro 82M",
          kind: "model",
          engine: "sherpa-onnx",
          modality: "audio",
          state: "installed",
          installed: true,
          supported: true,
          disk_bytes: 180000000,
        },
      ],
    });
  }
  if (endpoint === "/api/agent/v1/models/multimodal/install") {
    return Response.json({
      status: "pending_confirmation",
      approval_request_id: "dec_mm_1",
      room_id: "room_one",
      message_id: "msg_mm_1",
      expires_at: "2026-12-08T15:00:00Z",
      action_code: "models.multimodal.install",
      action_summary: "Install local multimodal model lx-kokoro-v1.1-multi",
    });
  }
  if (endpoint === "/api/agent/v1/models/multimodal/remove") {
    return Response.json({
      status: "pending_confirmation",
      approval_request_id: "dec_mm_2",
      room_id: "room_one",
      message_id: "msg_mm_2",
      expires_at: "2026-12-08T15:00:00Z",
      action_code: "models.multimodal.remove",
      action_summary: "Remove local multimodal model lx-kokoro-v1.1-multi",
    });
  }
  if (endpoint === "/api/agent/v1/models/custom") {
    return Response.json({
      computer_id: "lc_one",
      online: true,
      models: [
        {
          id: "custom-baai-bge-m3-onnx",
          name: "bge-m3-onnx",
          origin: "remote",
          category: "embedding",
          format: "onnx",
          engine: "onnx-runtime",
          repo_id: "BAAI/bge-m3-onnx",
          state: "installed",
          installed: true,
          disk_bytes: 524288000,
          deletes_files_on_remove: true,
        },
      ],
    });
  }
  if (endpoint === "/api/agent/v1/models/custom/probe") {
    return Response.json({
      computer_id: "lc_one",
      repo_id: "BAAI/bge-m3-onnx",
      source: "huggingface",
      suggested_id: "custom-baai-bge-m3-onnx",
      suggested_name: "bge-m3-onnx",
      detected_format: "onnx",
      suggested_category: "embedding",
      suggested_engine: "onnx-runtime",
      estimated_disk_bytes: 524288000,
      estimated_peak_bytes: 681574400,
      file_count: 4,
      has_weights: true,
      fit: "comfortable",
    });
  }
  if (endpoint === "/api/agent/v1/models/custom/install") {
    return Response.json({
      status: "pending_confirmation",
      approval_request_id: "dec_cm_1",
      room_id: "room_one",
      message_id: "msg_cm_1",
      expires_at: "2026-12-08T15:00:00Z",
      action_code: "models.custom.install",
      action_summary: "Install custom model BAAI/bge-m3-onnx",
    });
  }
  if (endpoint === "/api/agent/v1/models/custom/import") {
    return Response.json({
      computer_id: "lc_one",
      accepted: true,
      model: {
        id: "custom-my-onnx",
        name: "my-onnx",
        origin: "local_import",
        category: "embedding",
        format: "onnx",
        engine: "onnx-runtime",
        local_path: "/Users/demo/models/my-onnx",
        state: "installed",
        installed: true,
        disk_bytes: 1024000,
        deletes_files_on_remove: false,
      },
    });
  }
  if (endpoint === "/api/agent/v1/models/custom/remove") {
    return Response.json({
      status: "pending_confirmation",
      approval_request_id: "dec_cm_2",
      room_id: "room_one",
      message_id: "msg_cm_2",
      expires_at: "2026-12-08T15:00:00Z",
      action_code: "models.custom.remove",
      action_summary: "Remove custom model custom-baai-bge-m3-onnx",
    });
  }
  if (endpoint === "/api/agent/v1/system/status") {
    return Response.json({
      computer_id: "lc_one",
      online: true,
      supported: true,
      memory_pressure: "normal",
      memory_used_gb: 11.4,
      memory_total_gb: 24,
      disk_free_gb: 142.5,
      thermal_state: "nominal",
      bottleneck: "healthy",
      active_models_count: 1,
    });
  }
  const domainMock = await optionalAgentDomainMockResponse(endpoint, request);
  if (domainMock) return domainMock;
  if (endpoint === "/api/agent/v1/local-arena/guard") {
    return Response.json({
      host_total_memory_bytes: 25769803776,
      constrained_16gb: false,
      constrained_24gb: true,
      max_active_debates: 1,
      active_debates: 0,
      max_concurrency: 2,
      max_distinct_local_models: 1,
      active_local_model_bytes: 6442450944,
      heavy_model_single_concurrency: false,
      default_max_tokens_per_turn: 384,
      hard_max_tokens_per_turn: 512,
      default_max_total_tokens: 6000,
      hard_max_total_tokens: 8000,
      estimated_kv_budget_ceiling_mib: 307,
    });
  }
  if (endpoint === "/api/agent/v1/local-arena/debates") {
    return Response.json({
      debate_id: "debate_magi_1",
      topic: "Adaptive KV Compression Paper",
      moderator_model_id: "qwen3.5-9b",
      requested_rounds: 1,
      completed_rounds: 1,
      total_tokens: 610,
      budget_exhausted: false,
      verdict_card: {
        schema_version: 1,
        debate_id: "debate_magi_1",
        topic: "Adaptive KV Compression Paper",
        jury_mode: "single_local_multi_persona",
        summary: "2/3 Consensus · 1 Divergence on 32k context recall.",
        verdict_label: "split",
        tallies: { support: 2, caution: 0, oppose: 1, abstain: 0 },
        jurors: [
          {
            persona_id: "magi_melchior",
            name: "MELCHIOR",
            role_label: "Empirical Verifier",
            model_id: "qwen3.5-9b",
            provider: "local",
            stance: "support",
            light: "green",
            headline: "Verified throughput gain in section 4.2.",
            latency_ms: 480,
          },
          {
            persona_id: "magi_balthasar",
            name: "BALTHASAR",
            role_label: "Personal Vault Skeptic",
            model_id: "qwen3.5-9b",
            provider: "local",
            stance: "oppose",
            light: "red",
            headline: "Contradicts [[2026-11-oMLX-Bench]] recall test.",
            latency_ms: 510,
          },
          {
            persona_id: "magi_casper",
            name: "CASPER",
            role_label: "Migration Architect",
            model_id: "qwen3.5-9b",
            provider: "local",
            stance: "support",
            light: "green",
            headline: "Run a bounded 16k replay tomorrow morning.",
            latency_ms: 470,
          },
        ],
        consensus: ["Keep read-only isolation with zero auto Wiki writes."],
        divergences: [
          {
            topic: "Recall above 24k context",
            positions: [
              {
                personaId: "magi_balthasar",
                stance: "Matches [[2026-11-oMLX-Bench]] drop.",
              },
            ],
          },
        ],
        recommended_next_steps: [
          "[Adopt into Wiki] Record section 4.2 throughput benchmarks.",
          "[Mark for Experiment] Replay 16k recall test.",
          "[Reject & Archive] Skip CUDA kernel patch.",
        ],
        rounds_completed: 1,
        total_tokens: 610,
        budget_exhausted: false,
        parse_mode: "structured",
        memory_guard: {
          constrained_24gb: true,
          max_active_debates: 1,
          effective_concurrency: 2,
          active_local_model_id: "qwen3.5-9b",
          multi_local_blocked: true,
          shared_prefix_cache_enabled: true,
          estimated_kv_delta_mib: 148,
        },
        details_collapsed_by_default: true,
        created_at: "2026-12-09T06:30:00Z",
      },
    });
  }
  if (endpoint === "/api/agent/v1/rooms/jury-verdicts") {
    const body = (await request.json()) as {
      verdict_card: Record<string, unknown>;
      format?: string;
    };
    return Response.json(
      {
        accepted: true,
        room_id: "room_one",
        inbox_id: "room:room_one",
        message_id: "message_magi_1",
        format: body.format ?? "html_card",
        verdict_card: body.verdict_card,
        duplicate_request: false,
      },
      { status: 201 },
    );
  }
  if (endpoint.endsWith("/web/local-search/config"))
    return Response.json({
      enabled: true,
      sources: ["google", "bing", "baidu"],
      free_sources: ["duckduckgo", "you"],
      limit: 10,
      available_engines: [
        "google",
        "bing",
        "baidu",
        "brave_web",
        "sogou",
        "yahoo",
        "yandex",
      ],
      available_free_sources: ["duckduckgo", "you"],
      max_engines: 7,
    });
  if (endpoint.endsWith("/web/connect"))
    return Response.json({
      status: "connection_requested",
      room_id: "room_one",
      message_id: "message_card",
      interaction_id: "interaction_one",
    });
  throw new Error(`Missing response fixture: ${request.method} ${endpoint}`);
}

const token = `th_agent_${"A".repeat(43)}`;
/** The caller Context comes from the config.json profile scope. */
async function fixture(
  scope: TeamHubConfig["scope"] = { kind: "room", id: "room_one" },
) {
  const cwd = await mkdtemp(path.join(tmpdir(), "cli-openapi-"));
  const configDirectory = await mkdtemp(
    path.join(tmpdir(), "cli-openapi-config-"),
  );
  roots.push(cwd, configDirectory);
  await mkdir(path.join(cwd, "playground/skill/release-check"), {
    recursive: true,
  });
  await mkdir(path.join(cwd, "playground/wiki-vault/topics"), {
    recursive: true,
  });
  await writeFile(
    path.join(cwd, "playground/wiki-vault/topics/new-note.md"),
    "# New Note\n\nDraft thought for pull verification.\n",
    "utf8",
  );
  await mkdir(path.join(cwd, "playground/tree"), { recursive: true });
  await writeFile(path.join(cwd, "playground/report.txt"), "report\n");
  await writeFile(path.join(cwd, "playground/card.png"), imageBytes);
  await writeFile(path.join(cwd, "playground/report.md"), "# Report\n");
  await writeFile(path.join(cwd, "playground/tree/report.txt"), "report\n");
  await writeFile(
    path.join(cwd, "playground/skill/release-check/SKILL.md"),
    skillMarkdown,
  );
  await writeFile(
    path.join(cwd, "playground/bot.linger-agent.zip"),
    Uint8Array.from([0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0]),
  );
  await writeFile(
    path.join(cwd, "playground/magi-verdict.json"),
    JSON.stringify(magiVerdictFixture),
    "utf8",
  );
  await writeFile(
    path.join(cwd, "playground/clip.wav"),
    briefingWavFixtureBytes,
  );
  const operations: string[] = [];
  const requests: Request[] = [];
  const errors: string[] = [];
  const stdout: string[] = [];
  const stderr: string[] = [];
  let stdinProvider: AsyncIterable<Uint8Array | string> | undefined;
  const env = writeCliConfig(configDirectory, {
    url: "https://teamhub.test",
    token,
    scope,
  });
  const dependencies = {
    cwd,
    env,
    get stdin() {
      return stdinProvider;
    },
    stdout: (value: string) => {
      stdout.push(value);
    },
    stderr: (value: string) => {
      stderr.push(value);
    },
    fetch: (async (url, options) => {
      const request = new Request(url, options);
      requests.push(request.clone());
      try {
        const operation = await validateRequest(request.clone());
        const response = await respond(request);
        await validateResponse(request, response.clone());
        operations.push(operation);
        verifiedOperations.add(operation);
        return response;
      } catch (error) {
        errors.push(String(error));
        throw error;
      }
    }) as typeof fetch,
  };
  return {
    cwd,
    env,
    operations,
    requests,
    errors,
    stdout,
    stderr,
    setStdin(input: AsyncIterable<Uint8Array | string> | undefined) {
      stdinProvider = input;
    },
    async run(args: string[]) {
      stdout.length = 0;
      stderr.length = 0;
      const exit = await runCli([...args, "--json"], dependencies);
      expect(errors, errors.join("\n")).toEqual([]);
      expect(stderr.join(""), `${args.join(" ")} stderr`).toBe("");
      const rawStdout = stdout.join("");
      expect(rawStdout.trim(), `${args.join(" ")} stdout`).not.toBe("");
      const parsedStdout: unknown = JSON.parse(rawStdout);
      const expectedExit =
        parsedStdout &&
        typeof parsedStdout === "object" &&
        (parsedStdout as Record<string, unknown>).status ===
          "pending_confirmation"
          ? 6
          : 0;
      expect(exit, stderr.join("\n")).toBe(expectedExit);
      const descriptor = findCommand(args);
      expect(descriptor, args.join(" ")).toBeDefined();
      const schemaDoc = await commandSchema(descriptor!);
      expect(
        schemaDoc.output_schema,
        `${descriptor!.command.join(" ")} missing output_schema`,
      ).toBeDefined();
      validateStdoutAgainstSchema(
        schemaDoc.output_schema as object,
        parsedStdout,
        descriptor!.command.join(" "),
      );
      return parsedStdout;
    },
  };
}

describe("actual CLI HTTP exchanges against TeamHub OpenAPI", () => {
  it("uses the default Room for live reads and explicit Thread membership without changing the target", async () => {
    const f = await fixture();
    await f.run(["room", "members"]);
    expect(await f.requests.at(-1)!.json()).toEqual({ inbox_id: "room_one" });
    await f.run(["room", "protocol"]);
    expect(await f.requests.at(-1)!.json()).toEqual({ inbox_id: "room_one" });
    await f.run(["room", "members", "--thread", "thread_one"]);
    expect(await f.requests.at(-1)!.json()).toEqual({
      inbox_id: "thread:thread_one",
    });
    for (const request of f.requests) {
      expect(request.headers.get("x-teamhub-context-kind")).toBe("room");
      expect(request.headers.get("x-teamhub-context-id")).toBe("room_one");
    }
  });
  it("checks every CLI command's HTTP exchange, with no obsolete examples", () => {
    for (const definition of commandDefinitions)
      if (checkCategory(definition) === "route")
        expect(
          routesByToolName[definition.toolName],
          definition.command.join(" "),
        ).toBeDefined();
    expect(Object.keys(commandExamples).sort()).toEqual(
      [
        ...new Set(
          commandDefinitions
            .filter((item) => checkCategory(item) !== "connector")
            .map((item) => item.toolName),
        ),
      ].sort(),
    );
  });
  for (const descriptor of commandDefinitions.filter(
    (item) => checkCategory(item) !== "connector",
  )) {
    // The first exchange also loads lazy command modules and compiles schemas.
    // This suite checks HTTP contracts, not a five-second cold-start budget.
    it(
      descriptor.command.join(" "),
      async () => {
        const example = commandExamples[descriptor.toolName];
        expect(example).toBeDefined();
        const f = await fixture();
        if (descriptor.toolName === "replace_document") {
          await f.run([
            "docs",
            "get",
            "document_one",
            "-o",
            "download.html",
            "--format",
            "html",
          ]);
          await writeFile(path.join(f.cwd, "download.html"), "<p>Changed</p>");
          f.operations.length = 0;
          f.requests.length = 0;
        }
        if (descriptor.toolName === "mcp_serve") {
          const initializeFrame =
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: {
                protocolVersion: "2025-03-26",
                capabilities: {},
                clientInfo: {
                  name: "openapi-contract-test",
                  version: "1.0.0",
                },
              },
            }) + "\n";
          f.setStdin(
            (async function* () {
              yield initializeFrame;
            })(),
          );
        }
        await f.run([...descriptor.command, ...example!]);
        if (checkCategory(descriptor) === "offline") {
          expect(f.operations).toEqual([]);
          expect(f.requests).toEqual([]);
          return;
        }
        expect(f.operations.length).toBeGreaterThan(0);
        // Multi-request commands must reach their write stage, not just discovery.
        if (checkCategory(descriptor) === "multipart")
          expect(
            f.requests.some((request) =>
              request.headers
                .get("content-type")
                ?.startsWith("multipart/form-data"),
            ),
          ).toBe(true);
      },
      20_000,
    );
  }
  for (const example of fileExamples) {
    it(`file CLI ${example.args.join(" ")}`, async () => {
      const f = await fixture();
      if (example.downloadFirst) {
        const html = example.command.join(" ") === "docs replace";
        await f.run([
          "docs",
          "get",
          "document_one",
          "-o",
          html ? "download.html" : "download.txt",
          ...(html ? ["--format", "html"] : []),
        ]);
        await writeFile(
          path.join(f.cwd, html ? "download.html" : "download.txt"),
          html ? "<p>Changed</p>" : "Changed\n",
        );
        f.operations.length = 0;
        f.requests.length = 0;
      }
      await f.run(example.args);
      expect(f.operations.length).toBeGreaterThan(0);
    });
  }
  it.each([
    ["task", "get"],
    ["task", "list"],
    ["task", "members"],
    ["task", "finish"],
    ["room", "team-md"],
    ["room", "agents"],
    ["agents"],
    ["profile", "--name", "Reviewer", "--content", "Check evidence."],
    ["docs", "ls"],
    ["docs", "mutate"],
    ["publish"],
    ["skill", "publish"],
    ["build", "get"],
    ["human", "ask"],
    ["message", "fragment"],
  ])("rejects removed public route %j before HTTP", async (...args) => {
    const fetcher = vi.fn();
    expect(
      await runCli(args, {
        cwd: tmpdir(),
        env: {},
        fetch: fetcher,
        stdout: () => {},
        stderr: () => {},
      }),
    ).toBe(2);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("matches concrete routes before an earlier parameter route", () => {
    const paths = [
      { template: "/tasks/{id}", schema: "task" },
      { template: "/tasks/query", schema: "query" },
    ];
    expect(findOpenAPIPath(paths, "/tasks/query")?.schema).toBe("query");
    expect(findOpenAPIPath(paths, "/tasks/task_one")?.schema).toBe("task");
  });
  it("rejects the historical generic success fake against the real response schema", async () => {
    const f = await fixture();
    await f.run(["message", "send", ...commandExamples.send_message!]);
    await expect(
      validateResponse(f.requests[0]!, Response.json({ accepted: true })),
    ).rejects.toThrow("message_id");
  });
  it("validates nested response fields and rejects extra fields", async () => {
    const request = new Request(
      "https://teamhub.test/api/agent/v1/tasks/check",
      { method: "POST" },
    );
    await expect(
      validateResponse(
        request,
        Response.json({
          task: { ...taskDetail, queued_message_count: "none" },
        }),
      ),
    ).rejects.toThrow("data/task/queued_message_count must be integer");
    await expect(
      validateResponse(
        request,
        Response.json({ task: { ...taskDetail, unknown_field: true } }),
      ),
    ).rejects.toThrow("additional properties");
  });
  it("selects the error schema using the actual HTTP status", async () => {
    const request = new Request(
      "https://teamhub.test/api/agent/v1/presentation-sequences",
      {
        method: "POST",
      },
    );
    await expect(
      validateResponse(
        request,
        Response.json(
          {
            accepted: true,
            inbox_id: "room:room_one",
            sequence_id: "sequence_one",
          },
          { status: 400 },
        ),
      ),
    ).rejects.toThrow("required property 'error'");
    await expect(
      validateResponse(
        request,
        Response.json(
          {
            error: {
              code: "invalid_request",
              message: "Invalid message",
              request_id: "request_one",
            },
          },
          { status: 400 },
        ),
      ),
    ).resolves.toBeUndefined();
  });
  it("uses the default error response rather than another success status", async () => {
    const f = await fixture();
    await f.run([
      "profile",
      "skill",
      "publish",
      "playground/skill/release-check",
    ]);
    const request = f.requests[0]!;
    const created = await respond(request.clone());
    expect(created.status).toBe(201);
    await expect(
      validateResponse(
        request,
        Response.json(await created.json(), { status: 200 }),
      ),
    ).rejects.toThrow("required property 'error'");
  });
  it.each([undefined, "text/plain", "application/octet-stream"])(
    "rejects JSON response bodies with undeclared content type %s",
    async (contentType) => {
      const request = new Request(
        "https://teamhub.test/api/agent/v1/presentation-sequences",
        { method: "POST" },
      );
      const body = JSON.stringify({
        accepted: true,
        inbox_id: "room:room_one",
        sequence_id: "sequence_one",
        duplicate_request: false,
      });
      await expect(
        validateResponse(
          request,
          new Response(new TextEncoder().encode(body), {
            headers: contentType ? { "content-type": contentType } : {},
          }),
        ),
      ).rejects.toThrow("undeclared response content type");
      await expect(
        validateResponse(
          request,
          new Response(body, {
            headers: { "content-type": "application/json; charset=utf-8" },
          }),
        ),
      ).resolves.toBeUndefined();
    },
  );
  it("validates unchanged downloads and rejects retired pending responses", async () => {
    const request = new Request(
      "https://teamhub.test/api/agent/v1/files/document_one/content",
    );
    await expect(
      validateResponse(request, new Response(null, { status: 304 })),
    ).resolves.toBeUndefined();
    await expect(
      validateResponse(request, new Response(null, { status: 202 })),
    ).rejects.toThrow("undeclared response content type");
    await expect(
      validateResponse(request, new Response(downloadBytes, { status: 202 })),
    ).rejects.toThrow("undeclared response content type");
  });
  it("detects obsolete Connected Apps camelCase on the actual serialized request", async () => {
    const f = await fixture();
    await f.run(["apps", "execute", ...commandExamples.execute_app_tool!]);
    const actual = f.requests[0]!;
    const wrong = new Request(actual.url, {
      method: actual.method,
      headers: actual.headers,
      body: JSON.stringify({
        connectionId: "connection_one",
        toolSlug: "NOTION_FETCH_PAGE",
        toolVersion: "20261009_00",
        arguments: { page_id: "page_one" },
      }),
    });
    await expect(validateRequest(wrong)).rejects.toThrow(
      /connection_id|additional properties/,
    );
  });
  it("detects the historical missing Document semantic schema version after real encoding", async () => {
    const f = await fixture();
    await f.run([
      "docs",
      "update",
      ...commandExamples.apply_document_semantic_mutation!,
    ]);
    const actual = f.requests[0]!;
    const obsolete = (await actual.clone().json()) as Record<string, unknown>;
    delete obsolete.schema_version;
    await expect(
      validateRequest(
        new Request(actual.url, {
          method: actual.method,
          headers: actual.headers,
          body: JSON.stringify(obsolete),
        }),
      ),
    ).rejects.toThrow("schema_version");
  });
  it("rejects unsupported fields in real atomic message resource metadata", async () => {
    const f = await fixture();
    await f.run([
      "message",
      "send",
      "--content",
      "Report",
      "--attach",
      "playground/report.txt",
    ]);
    const actual = f.requests[0]!;
    const form = await actual.formData();
    const metadata = JSON.parse(displayText(form.get("metadata"))) as Record<
      string,
      unknown
    >;
    form.set(
      "metadata",
      JSON.stringify({ ...metadata, context_session_id: "internal-only" }),
    );
    const headers = new Headers(actual.headers);
    headers.delete("content-type");
    await expect(
      validateRequest(
        new Request(actual.url, { method: actual.method, headers, body: form }),
      ),
    ).rejects.toThrow("additional properties");
  });
  it("rejects undeclared methods and missing required fields rather than skipping schema checks", async () => {
    await expect(
      validateRequest(
        new Request(
          "https://teamhub.test/api/agent/v1/presentation-sequences",
          {
            method: "DELETE",
          },
        ),
      ),
    ).rejects.toThrow("Undeclared TeamHub method");
    await expect(
      validateRequest(
        new Request(
          "https://teamhub.test/api/agent/v1/presentation-sequences",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{}",
          },
        ),
      ),
    ).rejects.toThrow("required property");
  });
  it("validates cross-agent Routine list, pause, enable, update, run, and delete exchanges with --target-agent-id", async () => {
    const cases: Array<{ argv: string[]; expectedPaths: string[] }> = [
      {
        argv: ["routine", "list", "--target-agent-id", "actor_specialist_1"],
        expectedPaths: ["/api/agent/v1/routines/query"],
      },
      {
        argv: [
          "routine",
          "pause",
          "routine_one",
          "--target-agent-id",
          "actor_specialist_1",
        ],
        expectedPaths: ["/api/agent/v1/routines/pause"],
      },
      {
        argv: [
          "routine",
          "enable",
          "routine_one",
          "--target-agent-id",
          "actor_specialist_1",
        ],
        expectedPaths: ["/api/agent/v1/routines/enable"],
      },
      {
        argv: [
          "routine",
          "update",
          "routine_one",
          "--name",
          "Updated patrol",
          "--target-agent-id",
          "actor_specialist_1",
        ],
        expectedPaths: [
          "/api/agent/v1/routines/get",
          "/api/agent/v1/routines/updates",
        ],
      },
      {
        argv: [
          "routine",
          "run",
          "routine_one",
          "--target-agent-id",
          "actor_specialist_1",
        ],
        expectedPaths: ["/api/agent/v1/routines/run"],
      },
      {
        argv: [
          "routine",
          "delete",
          "routine_one",
          "--target-agent-id",
          "actor_specialist_1",
        ],
        expectedPaths: ["/api/agent/v1/routines/deletion"],
      },
    ];
    for (const tc of cases) {
      const f = await fixture();
      await f.run(tc.argv);
      expect(f.requests.map((req) => new URL(req.url).pathname)).toEqual(
        tc.expectedPaths,
      );
      for (const req of f.requests) {
        const body = (await req.clone().json()) as Record<string, unknown>;
        expect(body.target_agent_id).toBe("actor_specialist_1");
        await validateRequest(req.clone());
      }
    }
  });
  it("catches real stdout schema violations with Ajv", async () => {
    const descriptor = findCommand(["capabilities", "search"])!;
    const schemaDoc = await commandSchema(descriptor);
    expect(() =>
      validateStdoutAgainstSchema(
        schemaDoc.output_schema as object,
        { query: "docs", total_matches: "not-an-integer", matches: [] },
        "capabilities search",
      ),
    ).toThrow(/failed output_schema Ajv validation/u);
  });
});
