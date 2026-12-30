import type { WebRoute } from "@e2e-dev/web";

export interface MockActorRef {
  avatar_key?: string;
  display_name: string;
  handle: string;
  id: string;
  kind: "agent" | "human";
  tenant_id: string;
}

export interface MockRoom {
  archived_at?: string;
  created_at: string;
  created_by: MockActorRef;
  description?: string;
  direct_peer?: MockActorRef;
  direct_peer_active?: boolean;
  id: string;
  kind: "direct" | "room" | "thread";
  latest_message?: {
    author: MockActorRef;
    created_at: string;
    id: string;
    raw_message: string;
    room_seq: number;
  };
  latest_room_seq: number;
  member_preview?: MockActorRef[];
  name: string;
  read_through_room_seq: number;
  supports_membership_review?: boolean;
  tenant_id: string;
  unread_mention_count: number;
  unread_message_count: number;
  updated_at: string;
}

export interface MockMessage {
  attachments: Array<{
    filename: string;
    id: string;
    image_asset_id?: string;
    media_type: string;
    size_bytes: number;
  }>;
  author: MockActorRef;
  created_at: string;
  id: string;
  message_kind: "conversation";
  raw_message: string;
  room_id: string;
  segments: Array<{ content: string; type: "text" }>;
  tenant_id: string;
}

export interface MockWorkItem {
  archived_at?: string;
  assignees: Array<{
    actor: MockActorRef;
    assigned_at: string;
    assigned_by: MockActorRef;
  }>;
  created_at: string;
  created_by: MockActorRef;
  description: string;
  explicit_access_grants: unknown[];
  external_links?: Array<{
    kind: string;
    label: string;
    reference?: string;
    url?: string;
  }>;
  id: string;
  kind: "issue" | "task";
  number: number;
  origin_room_id?: string;
  priority: "high" | "low" | "medium" | "urgent";
  referenced_actors: MockActorRef[];
  resolution?: "canceled" | "completed";
  state: "in_progress" | "open" | "resolved" | "waiting";
  tenant_id: string;
  title: string;
  updated_at: string;
  updated_by: MockActorRef;
  version: number;
  wait_reason?: string;
  wake_source?: string;
}

export interface MockComment {
  author: MockActorRef;
  body: string;
  created_at: string;
  id: string;
  tenant_id: string;
  updated_at: string;
  work_item_id: string;
}

export interface MockPin {
  message: MockMessage;
  message_id: string;
  pinned_at: string;
  pinned_by_actor_id: string;
  room_id: string;
}

export interface MockHistoryShare {
  created_at: string;
  id: string;
  message_count: number;
  revoked: boolean;
  room_id: string;
  token: string;
  url?: string;
}

export interface MockStudioAgent {
  activity_label?: string;
  actor_id: string;
  avatar_key: string;
  compacting: boolean;
  decision_id?: string;
  display_name: string;
  error_streak: number;
  role?: string;
  room_id?: string;
  state:
    | "done"
    | "error"
    | "idle"
    | "look_around"
    | "needs_you"
    | "waiting_quota"
    | "working";
  updated_at: string;
}

export interface MockDocumentTreeNode {
  created_at: string;
  id: string;
  name?: string;
  node_kind: "document" | "folder";
  parent_id?: string;
  sort_key: string;
  updated_at: string;
}

export interface RecordedRequest {
  body: unknown;
  headers?: Readonly<Record<string, string>>;
  method: string;
  path: string;
  query: Record<string, string>;
}

export interface RouteOverrideResult {
  abort?: boolean;
  body?: string;
  contentType?: string;
  headers?: Record<string, string>;
  json?: unknown;
  status?: number;
}

export type RouteOverrideHandler = (
  request: RecordedRequest,
  dispatch: () => RouteOverrideResult,
) => Promise<RouteOverrideResult | undefined> | RouteOverrideResult | undefined;

interface RouteOverride {
  handler: RouteOverrideHandler;
  method: string;
  pattern: RegExp;
}

export interface MockTeamHubOptions {
  accountId?: string;
  authenticated?: boolean;
  readyzStatus?: number;
}

const CREATED_AT = "2026-11-15T09:00:00.000Z";
export const MOCK_TENANT_ID = "tenant-e2e";
export const MOCK_OWNER_EMAIL = "owner@linger.test";
export const MOCK_OWNER_PASSWORD = "linger-e2e-password";
export const MOCK_ANOTHER_ME_ACTOR_ID = "actor-linger";
export const MOCK_ANOTHER_ME_ROOM_ID = "room-another-me";
export const MOCK_RESEARCH_DM_ROOM_ID = "room-research-dm";
export const MOCK_PRIMARY_ROOM_ID = "room-general";
export const MOCK_DESIGN_ROOM_ID = "room-design";
export const MOCK_COMPUTER_ID = "computer-e2e-mac";
export const MOCK_VALID_SHARE_TOKEN = `room_share_${"A".repeat(43)}`;

function actorRef(
  id: string,
  kind: "agent" | "human",
  displayName: string,
  handle: string,
): MockActorRef {
  return {
    display_name: displayName,
    handle,
    id,
    kind,
    tenant_id: MOCK_TENANT_ID,
  };
}

function errorJson(status: number, code: string, message: string) {
  return {
    json: {
      error: {
        code,
        message,
        request_id: `e2e-${code.toLowerCase()}`,
      },
    },
    status,
  };
}

function page<T>(items: T[]) {
  return {
    items,
    page: { has_more: false },
  };
}

function parseRequestBody(raw?: string): unknown {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

function getRequestHeader(
  headers: Readonly<Record<string, string>> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return undefined;
}

function normalizeAudience(
  entries: ReadonlyArray<{ actor_id?: unknown; joined_at?: unknown }>,
): Array<{ actor_id: string; joined_at: string }> {
  return entries
    .map((entry) => ({
      actor_id: typeof entry.actor_id === "string" ? entry.actor_id : "",
      joined_at: typeof entry.joined_at === "string" ? entry.joined_at : "",
    }))
    .sort((left, right) => left.actor_id.localeCompare(right.actor_id));
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries
    .map(
      ([key, entryValue]) =>
        `${JSON.stringify(key)}:${canonicalJson(entryValue)}`,
    )
    .join(",")}}`;
}

// Match Go TeamHub (collaboration/messages.go): exclude expected_membership
// from the idempotency payload hash so renewed-audience retries replay cleanly.
function idempotencyPayloadFingerprint(body: unknown): string {
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const rest: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(
      body as Record<string, unknown>,
    )) {
      if (key === "expected_membership") continue;
      rest[key] = value;
    }
    return canonicalJson(rest);
  }
  return canonicalJson(body ?? null);
}

export class MockTeamHub {
  accountId: string;
  authenticated: boolean;
  readyzStatus: number;
  readonly requests: RecordedRequest[] = [];
  readonly unhandled: string[] = [];

  readonly owner: MockActorRef;
  readonly anotherMe: MockActorRef;
  readonly researcher: MockActorRef;
  readonly rooms: MockRoom[] = [];
  readonly messagesByRoom = new Map<string, MockMessage[]>();
  readonly pinsByRoom = new Map<string, MockPin[]>();
  readonly sharesByRoom = new Map<string, MockHistoryShare[]>();
  readonly workItems: MockWorkItem[] = [];
  readonly commentsByWorkItem = new Map<string, MockComment[]>();
  readonly documentTreeNodes: MockDocumentTreeNode[] = [];
  studioAgents: MockStudioAgent[];
  latestBriefing: Record<string, unknown> | null = null;
  meetingCoachQuietMode = false;
  sidebarOrganization: Record<string, unknown> = {
    collapsed_sections: [],
    custom_sections: [],
    manual_order: [],
    pinned_room_ids: [],
    sort_mode: "smart",
  };
  pocketNoteToday: { text: string; updated_at: string; version: number } = {
    text: "",
    updated_at: CREATED_AT,
    version: 0,
  };

  readonly #messageIdempotency = new Map<
    string,
    { fingerprint: string; message: MockMessage }
  >();
  readonly #overrides: RouteOverride[] = [];
  #counter = 100;

  constructor(options: MockTeamHubOptions = {}) {
    this.accountId = options.accountId ?? "account-owner";
    this.authenticated = options.authenticated ?? true;
    this.readyzStatus = options.readyzStatus ?? 200;

    this.owner = actorRef("actor-owner", "human", "Alex Rivera", "@alex");
    this.anotherMe = actorRef(
      MOCK_ANOTHER_ME_ACTOR_ID,
      "agent",
      "Linger",
      "@linger",
    );
    this.researcher = actorRef(
      "actor-research",
      "agent",
      "Research Analyst",
      "@research",
    );

    const generalRoom: MockRoom = {
      created_at: CREATED_AT,
      created_by: this.owner,
      description: "Core coordination room for release verification.",
      id: MOCK_PRIMARY_ROOM_ID,
      kind: "room",
      latest_room_seq: 2,
      member_preview: [this.owner, this.researcher],
      name: "Release HQ",
      read_through_room_seq: 2,
      supports_membership_review: true,
      tenant_id: MOCK_TENANT_ID,
      unread_mention_count: 0,
      unread_message_count: 0,
      updated_at: CREATED_AT,
    };

    const designRoom: MockRoom = {
      created_at: CREATED_AT,
      created_by: this.owner,
      description: "Design reviews and frontend polish.",
      id: MOCK_DESIGN_ROOM_ID,
      kind: "room",
      latest_room_seq: 1,
      member_preview: [this.owner, this.researcher],
      name: "Design Critique",
      read_through_room_seq: 1,
      supports_membership_review: true,
      tenant_id: MOCK_TENANT_ID,
      unread_mention_count: 0,
      unread_message_count: 0,
      updated_at: CREATED_AT,
    };

    const anotherMeRoom: MockRoom = {
      created_at: CREATED_AT,
      created_by: this.owner,
      description: "Direct chat with your Another Me.",
      direct_peer: this.anotherMe,
      direct_peer_active: true,
      id: MOCK_ANOTHER_ME_ROOM_ID,
      kind: "direct",
      latest_room_seq: 1,
      member_preview: [this.owner, this.anotherMe],
      name: "Chat",
      read_through_room_seq: 1,
      supports_membership_review: true,
      tenant_id: MOCK_TENANT_ID,
      unread_mention_count: 0,
      unread_message_count: 0,
      updated_at: CREATED_AT,
    };

    const researchDirectRoom: MockRoom = {
      created_at: CREATED_AT,
      created_by: this.owner,
      description: "Direct chat with Research Analyst.",
      direct_peer: this.researcher,
      direct_peer_active: true,
      id: MOCK_RESEARCH_DM_ROOM_ID,
      kind: "direct",
      latest_room_seq: 0,
      member_preview: [this.owner, this.researcher],
      name: "Research Analyst",
      read_through_room_seq: 0,
      supports_membership_review: true,
      tenant_id: MOCK_TENANT_ID,
      unread_mention_count: 0,
      unread_message_count: 0,
      updated_at: CREATED_AT,
    };

    this.rooms.push(generalRoom, designRoom, anotherMeRoom, researchDirectRoom);
    this.messagesByRoom.set(MOCK_RESEARCH_DM_ROOM_ID, []);

    this.messagesByRoom.set(MOCK_PRIMARY_ROOM_ID, [
      {
        attachments: [],
        author: this.researcher,
        created_at: "2026-11-15T09:05:00.000Z",
        id: "msg-release-1",
        message_kind: "conversation",
        raw_message:
          "Release checklist is ready for review before cutting the tag.",
        room_id: MOCK_PRIMARY_ROOM_ID,
        segments: [
          {
            content:
              "Release checklist is ready for review before cutting the tag.",
            type: "text",
          },
        ],
        tenant_id: MOCK_TENANT_ID,
      },
      {
        attachments: [],
        author: this.owner,
        created_at: "2026-11-15T09:08:00.000Z",
        id: "msg-release-2",
        message_kind: "conversation",
        raw_message: "Confirming all automated E2E checks pass.",
        room_id: MOCK_PRIMARY_ROOM_ID,
        segments: [
          {
            content: "Confirming all automated E2E checks pass.",
            type: "text",
          },
        ],
        tenant_id: MOCK_TENANT_ID,
      },
    ]);

    this.messagesByRoom.set(MOCK_DESIGN_ROOM_ID, [
      {
        attachments: [],
        author: this.researcher,
        created_at: "2026-11-15T09:10:00.000Z",
        id: "msg-design-1",
        message_kind: "conversation",
        raw_message: "Updated typography tokens for compact sidebars.",
        room_id: MOCK_DESIGN_ROOM_ID,
        segments: [
          {
            content: "Updated typography tokens for compact sidebars.",
            type: "text",
          },
        ],
        tenant_id: MOCK_TENANT_ID,
      },
    ]);

    this.messagesByRoom.set(MOCK_ANOTHER_ME_ROOM_ID, [
      {
        attachments: [],
        author: this.anotherMe,
        created_at: "2026-11-15T09:01:00.000Z",
        id: "msg-another-me-1",
        message_kind: "conversation",
        raw_message: "Good morning! Everything is ready in your workspace.",
        room_id: MOCK_ANOTHER_ME_ROOM_ID,
        segments: [
          {
            content: "Good morning! Everything is ready in your workspace.",
            type: "text",
          },
        ],
        tenant_id: MOCK_TENANT_ID,
      },
    ]);

    this.workItems.push(
      {
        assignees: [
          {
            actor: this.researcher,
            assigned_at: CREATED_AT,
            assigned_by: this.owner,
          },
        ],
        created_at: CREATED_AT,
        created_by: this.owner,
        description: "Verify every web route under e2e-inc/e2e automation.",
        explicit_access_grants: [],
        id: "wi-e2e-1",
        kind: "issue",
        number: 101,
        origin_room_id: MOCK_PRIMARY_ROOM_ID,
        priority: "high",
        referenced_actors: [],
        state: "in_progress",
        tenant_id: MOCK_TENANT_ID,
        title: "Harden web E2E coverage",
        updated_at: CREATED_AT,
        updated_by: this.owner,
        version: 1,
      },
      {
        assignees: [],
        created_at: CREATED_AT,
        created_by: this.owner,
        description: "Shipped clean release notes.",
        explicit_access_grants: [],
        id: "wi-e2e-2",
        kind: "issue",
        number: 102,
        origin_room_id: MOCK_DESIGN_ROOM_ID,
        priority: "medium",
        referenced_actors: [],
        resolution: "completed",
        state: "resolved",
        tenant_id: MOCK_TENANT_ID,
        title: "Audit design tokens",
        updated_at: CREATED_AT,
        updated_by: this.owner,
        version: 1,
      },
    );

    this.commentsByWorkItem.set("wi-e2e-1", []);
    this.commentsByWorkItem.set("wi-e2e-2", []);

    this.studioAgents = [
      {
        activity_label: "Confirm shell command execution in repository",
        actor_id: this.anotherMe.id,
        avatar_key: "linger",
        compacting: false,
        decision_id: "dec-high-risk-1",
        display_name: this.anotherMe.display_name,
        error_streak: 0,
        role: "Personal Delegate",
        room_id: MOCK_ANOTHER_ME_ROOM_ID,
        state: "needs_you",
        updated_at: CREATED_AT,
      },
      {
        actor_id: this.researcher.id,
        avatar_key: "research",
        compacting: false,
        display_name: this.researcher.display_name,
        error_streak: 0,
        role: "Research Specialist",
        room_id: MOCK_PRIMARY_ROOM_ID,
        state: "idle",
        updated_at: CREATED_AT,
      },
    ];
  }

  override(
    method: string,
    pattern: RegExp,
    handler: RouteOverrideHandler,
  ): this {
    this.#overrides.push({
      handler,
      method: method.toUpperCase(),
      pattern,
    });
    return this;
  }

  requestsTo(method: string, pathPattern: RegExp): RecordedRequest[] {
    const upper = method.toUpperCase();
    return this.requests.filter(
      (req) => req.method === upper && pathPattern.test(req.path),
    );
  }

  async handle(route: WebRoute): Promise<void> {
    const parsedUrl = new URL(route.request.url);
    const pathname = parsedUrl.pathname;

    if (
      !pathname.startsWith("/v0/") &&
      !pathname.startsWith("/v1/") &&
      pathname !== "/readyz"
    ) {
      await route.continue();
      return;
    }

    const method = route.request.method.toUpperCase();
    const recorded: RecordedRequest = {
      body: parseRequestBody(route.request.postData),
      headers: route.request.headers,
      method,
      path: pathname,
      query: Object.fromEntries(parsedUrl.searchParams.entries()),
    };
    this.requests.push(recorded);

    for (let index = this.#overrides.length - 1; index >= 0; index -= 1) {
      const entry = this.#overrides[index]!;
      if (entry.method !== method || !entry.pattern.test(pathname)) continue;
      const overridden = await entry.handler(recorded, () =>
        this.#dispatch(recorded, parsedUrl),
      );
      if (overridden !== undefined) {
        await fulfill(route, overridden);
        return;
      }
    }

    const response = this.#dispatch(recorded, parsedUrl);
    await fulfill(route, response);
  }

  #nextId(prefix: string): string {
    this.#counter += 1;
    return `${prefix}-${this.#counter}`;
  }

  #roomActors(room: MockRoom): MockActorRef[] {
    return room.kind === "direct" && room.direct_peer
      ? [this.owner, room.direct_peer]
      : (room.member_preview ?? [this.owner, this.researcher]);
  }

  #roomAudience(
    room: MockRoom,
  ): Array<{ actor_id: string; joined_at: string }> {
    return normalizeAudience(
      this.#roomActors(room).map((actor) => ({
        actor_id: actor.id,
        joined_at: CREATED_AT,
      })),
    );
  }

  #identity() {
    return {
      account: {
        created_at: CREATED_AT,
        email: MOCK_OWNER_EMAIL,
        id: this.accountId,
      },
      actors: [this.owner],
    };
  }

  #tenant() {
    return {
      created_at: CREATED_AT,
      id: MOCK_TENANT_ID,
      name: "Linger Verification Space",
    };
  }

  #agents() {
    return [
      {
        actor: this.anotherMe,
        agent_management_id: "mgmt-linger",
        agent_type: "anotherme",
        availability: {
          active_task_count: 0,
          label: "Online",
          status: "online",
        },
        configuration_revision: 1,
        created_at: CREATED_AT,
        created_by: this.owner,
        description: "Personal Delegate",
        instructions: "",
        runtime: {
          model: "gpt-5.4",
          placement: {
            computer_id: MOCK_COMPUTER_ID,
            runtime_type: "codex",
            type: "local",
            workspace_grant_id: "grant-1",
          },
        },
        skill_bindings: [],
        updated_at: CREATED_AT,
        visibility_scope: "sponsor",
      },
      {
        actor: this.researcher,
        agent_management_id: "mgmt-research",
        agent_type: "general",
        availability: {
          active_task_count: 0,
          label: "Online",
          status: "online",
        },
        configuration_revision: 1,
        created_at: CREATED_AT,
        created_by: this.owner,
        description: "Research specialist",
        instructions: "",
        runtime: {
          model: "gpt-5.4",
          placement: {
            computer_id: MOCK_COMPUTER_ID,
            runtime_type: "codex",
            type: "local",
            workspace_grant_id: "grant-1",
          },
        },
        skill_bindings: [],
        updated_at: CREATED_AT,
        visibility_scope: "workspace",
      },
    ];
  }

  #computers() {
    return [
      {
        computer_id: MOCK_COMPUTER_ID,
        created_at: CREATED_AT,
        display_name: "Verify Mac",
        last_seen_at: CREATED_AT,
        os_version: "macOS 15",
        owner_actor_id: this.owner.id,
        platform: "darwin",
        runtimes: [
          {
            models: [{ id: "gpt-5.4", label: "GPT-5.4" }],
            status: "ready",
            type: "codex",
          },
        ],
        status: "online",
        tenant_id: MOCK_TENANT_ID,
        version: "0.4.0",
        workspace_grants: [
          {
            grant_id: "grant-1",
            label: "Workspace",
            path: "/workspace",
          },
        ],
      },
    ];
  }

  #dispatch(req: RecordedRequest, url: URL): RouteOverrideResult {
    const { method, path, body } = req;

    // Health probe used by FullPageRouteErrorView auto-recovery
    if (path === "/readyz") {
      return this.readyzStatus === 200
        ? { json: { ok: true, service: "linger-e2e-mock" }, status: 200 }
        : {
            json: { ok: false, service: "linger-e2e-mock" },
            status: this.readyzStatus,
          };
    }

    // Anonymous public routes
    if (method === "POST" && path === "/v0/shared-room-history/read") {
      const input = (body ?? {}) as { after?: number; token?: string };
      if (input.token !== MOCK_VALID_SHARE_TOKEN) {
        return errorJson(404, "SHARE_NOT_FOUND", "Share not found or revoked");
      }
      if ((input.after ?? 0) === 0) {
        return {
          json: {
            items: [
              {
                attachments: [
                  {
                    filename: "release-checklist.pdf",
                    id: "att-1",
                    media_type: "application/pdf",
                    size_bytes: 2048,
                  },
                ],
                author: this.researcher,
                body: "First page snapshot message with **bold** markdown.",
                created_at: "2026-11-15T09:05:00.000Z",
                id: "shared-msg-1",
                room_seq: 1,
                segments: [
                  {
                    content:
                      "First page snapshot message with **bold** markdown.",
                    type: "text",
                  },
                ],
              },
              {
                attachments: [],
                author: this.owner,
                body: "Second shared turn verifying playback pace.",
                created_at: "2026-11-15T09:05:10.000Z",
                id: "shared-msg-2",
                room_seq: 2,
                segments: [
                  {
                    content: "Second shared turn verifying playback pace.",
                    type: "text",
                  },
                ],
              },
            ],
            next_after: 2,
            share: {
              created_at: CREATED_AT,
              message_count: 3,
              room_name: "Release HQ Snapshot",
            },
          },
          status: 200,
        };
      }
      return {
        json: {
          items: [
            {
              attachments: [],
              author: this.anotherMe,
              body: "Final archived page message loaded via Load more.",
              created_at: "2026-11-15T09:06:00.000Z",
              id: "shared-msg-3",
              room_seq: 3,
              segments: [
                {
                  content: "Final archived page message loaded via Load more.",
                  type: "text",
                },
              ],
            },
          ],
          next_after: 0,
          share: {
            created_at: CREATED_AT,
            message_count: 3,
            room_name: "Release HQ Snapshot",
          },
        },
        status: 200,
      };
    }

    if (method === "POST" && path === "/v0/external-connection-completions") {
      return { status: 204 };
    }

    // Auth endpoints
    if (method === "POST" && path === "/v0/auth/login") {
      const input = (body ?? {}) as { identifier?: string; password?: string };
      if (
        input.identifier === MOCK_OWNER_EMAIL &&
        input.password === MOCK_OWNER_PASSWORD
      ) {
        this.authenticated = true;
        return {
          json: {
            account_id: this.accountId,
            created_at: CREATED_AT,
            expires_at: "2026-12-31T00:00:00.000Z",
            id: "session-e2e",
            identity: this.#identity(),
          },
          status: 200,
        };
      }
      return errorJson(
        401,
        "INVALID_CREDENTIALS",
        "Email or password is incorrect.",
      );
    }

    if (method === "POST" && path === "/v0/auth/logout") {
      this.authenticated = false;
      return { status: 204 };
    }

    // Require authentication for remaining /v0 and /v1 endpoints
    if (!this.authenticated) {
      return errorJson(401, "UNAUTHORIZED", "Authentication required");
    }

    // SSE stream stub
    if (
      method === "GET" &&
      (path === "/v0/events" || path.endsWith("/stream"))
    ) {
      return {
        body: ": connected\n\n",
        contentType: "text/event-stream; charset=utf-8",
        status: 200,
      };
    }

    // Session / Identity / Tenant bootstrap
    if ((method === "GET" || method === "POST") && path === "/v0/session") {
      return {
        json: {
          account_id: this.accountId,
          created_at: CREATED_AT,
          expires_at: "2026-12-31T00:00:00.000Z",
          id: "session-e2e",
          identity: this.#identity(),
        },
        status: 200,
      };
    }

    if (method === "GET" && path === "/v0/me") {
      return { json: this.#identity(), status: 200 };
    }

    if (method === "GET" && path === "/v0/tenants") {
      return { json: { items: [this.#tenant()] }, status: 200 };
    }

    if (method === "GET" && path === `/v0/tenants/${MOCK_TENANT_ID}`) {
      return { json: this.#tenant(), status: 200 };
    }

    if (
      method === "GET" &&
      path === `/v0/tenants/${MOCK_TENANT_ID}/another-me`
    ) {
      return {
        json: {
          agent_actor_id: this.anotherMe.id,
          room_id: MOCK_ANOTHER_ME_ROOM_ID,
        },
        status: 200,
      };
    }

    if (method === "GET" && path === `/v0/tenants/${MOCK_TENANT_ID}/actors`) {
      return {
        json: page([this.owner, this.anotherMe, this.researcher]),
        status: 200,
      };
    }

    if (
      method === "GET" &&
      path === `/v0/tenants/${MOCK_TENANT_ID}/account-profile`
    ) {
      return {
        json: {
          bio: "",
          bio_user_managed: false,
          email: MOCK_OWNER_EMAIL,
          name: this.owner.display_name,
          name_user_managed: false,
          organization: "Linger",
          organization_user_managed: false,
        },
        status: 200,
      };
    }

    if (method === "GET" && path === `/v0/tenants/${MOCK_TENANT_ID}/agents`) {
      return { json: page(this.#agents()), status: 200 };
    }

    if (
      method === "GET" &&
      path === `/v0/tenants/${MOCK_TENANT_ID}/agent-availability`
    ) {
      return {
        json: page(
          this.#agents().map((agent) => ({
            actor_id: agent.actor.id,
            availability: agent.availability,
          })),
        ),
        status: 200,
      };
    }

    if (
      method === "GET" &&
      path === `/v0/tenants/${MOCK_TENANT_ID}/skill-manifests`
    ) {
      return { json: page([]), status: 200 };
    }

    if (
      method === "GET" &&
      path === `/v0/tenants/${MOCK_TENANT_ID}/agent-templates`
    ) {
      return { json: { items: [] }, status: 200 };
    }

    if (
      method === "GET" &&
      path === `/v0/tenants/${MOCK_TENANT_ID}/room-activity`
    ) {
      return {
        json: {
          failed_room_ids: [],
          running_room_ids: [],
          running_tasks: [],
        },
        status: 200,
      };
    }

    if (
      method === "GET" &&
      path === `/v0/tenants/${MOCK_TENANT_ID}/inbox/needs-you`
    ) {
      const waitingItems = this.workItems.filter(
        (item) => item.state === "waiting" && !item.archived_at,
      );
      const needsYouDecisions = this.studioAgents
        .filter((agent) => agent.state === "needs_you" && agent.decision_id)
        .map((agent) => ({
          card: {
            card_type: "personal_notice",
            decision_id: agent.decision_id!,
            decision_owner: this.owner,
            intent: "decision_requested",
            kind: "runtime_permission",
            requester: this.anotherMe,
            runtime_permission: {
              input: "git apply deploy.patch",
              kind: "code",
              patch:
                "--- a/deploy.sh\n+++ b/deploy.sh\n@@ -1 +1 @@\n-old\n+new",
              rationale: "Apply deployment patch in repository",
              title: "Apply deployment patch",
              tool: "bash",
            },
            status: "pending",
            title: "Apply deployment patch",
            version: 1,
          },
          created_at: CREATED_AT,
          decision_id: agent.decision_id!,
          message_id: "msg-dec-high-risk-1",
          room_id: agent.room_id ?? MOCK_ANOTHER_ME_ROOM_ID,
          room_kind: "direct",
          room_member_decision_allowed: false,
          room_name: "Chat",
          snoozed: false,
        }));
      return {
        json: {
          counts: {
            needs_you: needsYouDecisions.length,
            snoozed: 0,
            waiting: waitingItems.length,
          },
          decisions: needsYouDecisions,
          generated_at: CREATED_AT,
          herdr_terminals: [],
          waiting_work_items: waitingItems.map((item) => ({
            needs_approval: false,
            origin_room_name:
              this.rooms.find((room) => room.id === item.origin_room_id)
                ?.name ?? "Release HQ",
            pending_decision_ids: [],
            snoozed: false,
            work_item: item,
          })),
        },
        status: 200,
      };
    }

    if (
      method === "GET" &&
      path === `/v0/tenants/${MOCK_TENANT_ID}/sidebar-organization`
    ) {
      return { json: this.sidebarOrganization, status: 200 };
    }

    if (
      method === "PUT" &&
      path === `/v0/tenants/${MOCK_TENANT_ID}/sidebar-organization`
    ) {
      this.sidebarOrganization = (body ?? {}) as Record<string, unknown>;
      return { json: this.sidebarOrganization, status: 200 };
    }

    if (
      method === "GET" &&
      path === `/v0/tenants/${MOCK_TENANT_ID}/side-chats`
    ) {
      return { json: { items: [] }, status: 200 };
    }

    // Rooms CRUD
    if (method === "GET" && path === `/v0/tenants/${MOCK_TENANT_ID}/rooms`) {
      return { json: page(this.rooms), status: 200 };
    }

    if (method === "POST" && path === `/v0/tenants/${MOCK_TENANT_ID}/rooms`) {
      const input = (body ?? {}) as { description?: string; name?: string };
      const now = new Date().toISOString();
      const created: MockRoom = {
        created_at: now,
        created_by: this.owner,
        description: input.description ?? "",
        id: this.#nextId("room"),
        kind: "room",
        latest_room_seq: 0,
        member_preview: [this.owner],
        name: input.name || "New Room",
        read_through_room_seq: 0,
        supports_membership_review: true,
        tenant_id: MOCK_TENANT_ID,
        unread_mention_count: 0,
        unread_message_count: 0,
        updated_at: now,
      };
      this.rooms.push(created);
      this.messagesByRoom.set(created.id, []);
      return { json: created, status: 201 };
    }

    const roomMatch = /^\/v0\/rooms\/([^/]+)$/.exec(path);
    if (roomMatch) {
      const roomId = decodeURIComponent(roomMatch[1]!);
      const roomIndex = this.rooms.findIndex((r) => r.id === roomId);
      if (roomIndex < 0)
        return errorJson(404, "ROOM_NOT_FOUND", "Room not found");
      if (method === "GET") {
        return { json: this.rooms[roomIndex]!, status: 200 };
      }
      if (method === "PATCH") {
        const patch = (body ?? {}) as Partial<MockRoom>;
        const updated: MockRoom = {
          ...this.rooms[roomIndex]!,
          ...patch,
          updated_at: new Date().toISOString(),
        };
        this.rooms[roomIndex] = updated;
        return { json: updated, status: 200 };
      }
      if (method === "DELETE") {
        this.rooms.splice(roomIndex, 1);
        return { status: 204 };
      }
    }

    const roomArchiveMatch = /^\/v0\/rooms\/([^/]+)\/archive$/.exec(path);
    if (roomArchiveMatch && method === "PUT") {
      const roomId = decodeURIComponent(roomArchiveMatch[1]!);
      const roomIndex = this.rooms.findIndex((r) => r.id === roomId);
      if (roomIndex < 0)
        return errorJson(404, "ROOM_NOT_FOUND", "Room not found");
      const input = (body ?? {}) as { archived?: boolean };
      const updated: MockRoom = {
        ...this.rooms[roomIndex]!,
        archived_at: input.archived ? new Date().toISOString() : undefined,
        updated_at: new Date().toISOString(),
      };
      this.rooms[roomIndex] = updated;
      return { json: updated, status: 200 };
    }

    const roomMembersMatch = /^\/v0\/rooms\/([^/]+)\/members$/.exec(path);
    if (roomMembersMatch && method === "GET") {
      const roomId = decodeURIComponent(roomMembersMatch[1]!);
      const room = this.rooms.find((r) => r.id === roomId);
      if (!room) return errorJson(404, "ROOM_NOT_FOUND", "Room not found");
      const actors = this.#roomActors(room);
      return {
        json: {
          items: actors.map((actor, index) => ({
            actor,
            added_by: this.owner,
            joined_at: CREATED_AT,
            role: index === 0 ? "owner" : "member",
            room_id: roomId,
            updated_at: CREATED_AT,
          })),
          page: { has_more: false },
          snapshot_room_seq: room.latest_room_seq,
        },
        status: 200,
      };
    }

    const roomMessagesMatch = /^\/v0\/rooms\/([^/]+)\/messages$/.exec(path);
    if (roomMessagesMatch) {
      const roomId = decodeURIComponent(roomMessagesMatch[1]!);
      const room = this.rooms.find((r) => r.id === roomId);
      if (!room) return errorJson(404, "ROOM_NOT_FOUND", "Room not found");
      if (method === "GET") {
        const items = this.messagesByRoom.get(roomId) ?? [];
        return {
          json: {
            items,
            page: { has_more: false },
            snapshot_room_seq: room.latest_room_seq,
          },
          status: 200,
        };
      }
      if (method === "POST") {
        const rawIdempotencyKey = getRequestHeader(
          req.headers,
          "idempotency-key",
        );
        if (rawIdempotencyKey !== undefined && !rawIdempotencyKey.trim()) {
          return errorJson(
            400,
            "INVALID_IDEMPOTENCY_KEY",
            "a valid Idempotency-Key is required",
          );
        }
        const idempotencyKey = rawIdempotencyKey?.trim();
        const payloadFingerprint = idempotencyPayloadFingerprint(body);
        const replayKey = idempotencyKey
          ? `${encodeURIComponent(this.accountId)}:${encodeURIComponent(roomId)}:${encodeURIComponent(idempotencyKey)}`
          : undefined;
        if (replayKey) {
          const replayed = this.#messageIdempotency.get(replayKey);
          if (replayed) {
            if (replayed.fingerprint !== payloadFingerprint) {
              return errorJson(
                409,
                "IDEMPOTENCY_KEY_REUSED",
                "idempotency key was used with different input",
              );
            }
            return { json: replayed.message, status: 201 };
          }
        }
        const input = (body ?? {}) as {
          expected_membership?: Array<{
            actor_id?: unknown;
            joined_at?: unknown;
          }>;
          raw_message?: string;
          segments?: Array<{ content: string; type: "text" }>;
        };
        if (
          room.supports_membership_review !== false &&
          Array.isArray(input.expected_membership) &&
          JSON.stringify(normalizeAudience(input.expected_membership)) !==
            JSON.stringify(this.#roomAudience(room))
        ) {
          return errorJson(
            409,
            "ROOM_MEMBERS_CHANGED",
            "Room members changed.",
          );
        }
        const raw =
          input.raw_message ??
          (input.segments ?? []).map((s) => s.content).join("");
        const now = new Date().toISOString();
        const created: MockMessage = {
          attachments: [],
          author: this.owner,
          created_at: now,
          id: this.#nextId("msg"),
          message_kind: "conversation",
          raw_message: raw,
          room_id: roomId,
          segments: input.segments ?? [{ content: raw, type: "text" }],
          tenant_id: MOCK_TENANT_ID,
        };
        const existing = this.messagesByRoom.get(roomId) ?? [];
        this.messagesByRoom.set(roomId, [...existing, created]);
        room.latest_room_seq += 1;
        room.read_through_room_seq = room.latest_room_seq;
        room.latest_message = {
          author: created.author,
          created_at: created.created_at,
          id: created.id,
          raw_message: created.raw_message,
          room_seq: room.latest_room_seq,
        };
        if (replayKey) {
          this.#messageIdempotency.set(replayKey, {
            fingerprint: payloadFingerprint,
            message: created,
          });
        }
        return { json: created, status: 201 };
      }
    }

    const roomMessagePinMatch =
      /^\/v0\/rooms\/([^/]+)\/messages\/([^/]+)\/pin$/.exec(path);
    if (roomMessagePinMatch) {
      const roomId = decodeURIComponent(roomMessagePinMatch[1]!);
      const messageId = decodeURIComponent(roomMessagePinMatch[2]!);
      const pins = this.pinsByRoom.get(roomId) ?? [];
      if (method === "PUT") {
        const msg = (this.messagesByRoom.get(roomId) ?? []).find(
          (m) => m.id === messageId,
        );
        if (!msg)
          return errorJson(404, "MESSAGE_NOT_FOUND", "Message not found");
        const existing = pins.find((p) => p.message_id === msg.id);
        if (existing) return { json: existing, status: 200 };
        const pin: MockPin = {
          message: msg,
          message_id: msg.id,
          pinned_at: new Date().toISOString(),
          pinned_by_actor_id: this.owner.id,
          room_id: roomId,
        };
        this.pinsByRoom.set(roomId, [pin, ...pins]);
        return { json: pin, status: 200 };
      }
      if (method === "DELETE") {
        this.pinsByRoom.set(
          roomId,
          pins.filter((p) => p.message_id !== messageId),
        );
        return { status: 204 };
      }
    }

    const roomPinsMatch = /^\/v0\/rooms\/([^/]+)\/pins(?:\/([^/]+))?$/.exec(
      path,
    );
    if (roomPinsMatch) {
      const roomId = decodeURIComponent(roomPinsMatch[1]!);
      const messageIdParam = roomPinsMatch[2]
        ? decodeURIComponent(roomPinsMatch[2])
        : undefined;
      const pins = this.pinsByRoom.get(roomId) ?? [];
      if (method === "GET") {
        return { json: { items: pins }, status: 200 };
      }
      if (method === "POST") {
        const input = (body ?? {}) as { message_id?: string };
        const targetId = messageIdParam ?? input.message_id;
        const msg = (this.messagesByRoom.get(roomId) ?? []).find(
          (m) => m.id === targetId,
        );
        if (!msg)
          return errorJson(404, "MESSAGE_NOT_FOUND", "Message not found");
        const existing = pins.find((p) => p.message_id === msg.id);
        if (existing) return { json: existing, status: 200 };
        const pin: MockPin = {
          message: msg,
          message_id: msg.id,
          pinned_at: new Date().toISOString(),
          pinned_by_actor_id: this.owner.id,
          room_id: roomId,
        };
        this.pinsByRoom.set(roomId, [pin, ...pins]);
        return { json: pin, status: 201 };
      }
      if (method === "DELETE" && messageIdParam) {
        this.pinsByRoom.set(
          roomId,
          pins.filter((p) => p.message_id !== messageIdParam),
        );
        return { status: 204 };
      }
    }

    const shareCreateMatch =
      /^\/v0\/rooms\/([^/]+)\/history-shares\/create$/.exec(path);
    if (shareCreateMatch && method === "POST") {
      const roomId = decodeURIComponent(shareCreateMatch[1]!);
      const id = this.#nextId("share");
      const share: MockHistoryShare = {
        created_at: new Date().toISOString(),
        id,
        message_count: (this.messagesByRoom.get(roomId) ?? []).length,
        revoked: false,
        room_id: roomId,
        token: MOCK_VALID_SHARE_TOKEN,
        url: `${url.origin}/shared-room-history#${MOCK_VALID_SHARE_TOKEN}`,
      };
      const existing = this.sharesByRoom.get(roomId) ?? [];
      this.sharesByRoom.set(roomId, [share, ...existing]);
      return { json: share, status: 201 };
    }

    const shareItemMatch =
      /^\/v0\/rooms\/([^/]+)\/history-shares(?:\/([^/]+))?$/.exec(path);
    if (shareItemMatch) {
      const roomId = decodeURIComponent(shareItemMatch[1]!);
      const shareId = shareItemMatch[2]
        ? decodeURIComponent(shareItemMatch[2])
        : undefined;
      const shares = this.sharesByRoom.get(roomId) ?? [];
      if (method === "GET") {
        return { json: { items: shares }, status: 200 };
      }
      if (method === "DELETE" && shareId) {
        for (const share of shares) {
          if (share.id === shareId) share.revoked = true;
        }
        return { status: 204 };
      }
    }

    // Room auxiliary endpoints
    if (
      /^\/v0\/rooms\/[^/]+\/(events|run-statuses|background-tasks|side-chats|queued-messages|routines|documents|work-items|runtime-presentation-runs)$/.test(
        path,
      ) &&
      method === "GET"
    ) {
      return {
        json: {
          has_more: false,
          items: [],
          latest_room_seq: 0,
          page: { has_more: false },
        },
        status: 200,
      };
    }

    if (/^\/v0\/rooms\/[^/]+\/team-md$/.test(path) && method === "GET") {
      return errorJson(404, "NOT_FOUND", "No team.md");
    }

    if (/^\/v0\/rooms\/[^/]+\/presence$/.test(path) && method === "POST") {
      return { status: 204 };
    }

    if (/^\/v0\/rooms\/[^/]+\/read-state$/.test(path) && method === "PUT") {
      return {
        json: {
          read_through_room_seq: 1,
          unread_mention_count: 0,
          unread_message_count: 0,
        },
        status: 200,
      };
    }

    // Work items CRUD
    if (
      path === `/v0/tenants/${MOCK_TENANT_ID}/work-items` &&
      method === "GET"
    ) {
      const includeArchived = url.searchParams.get("archived") === "true";
      const items = this.workItems.filter(
        (item) => includeArchived || !item.archived_at,
      );
      return { json: page(items), status: 200 };
    }

    if (
      path === `/v0/tenants/${MOCK_TENANT_ID}/work-items` &&
      method === "POST"
    ) {
      const input = (body ?? {}) as {
        description?: string;
        kind?: "issue" | "task";
        origin_room_id?: string;
        priority?: "high" | "low" | "medium" | "urgent";
        title?: string;
      };
      const now = new Date().toISOString();
      const created: MockWorkItem = {
        assignees: [],
        created_at: now,
        created_by: this.owner,
        description: input.description ?? "",
        explicit_access_grants: [],
        id: this.#nextId("wi"),
        kind: input.kind ?? "issue",
        number: 200 + this.workItems.length,
        origin_room_id: input.origin_room_id ?? MOCK_PRIMARY_ROOM_ID,
        priority: input.priority ?? "medium",
        referenced_actors: [],
        state: "open",
        tenant_id: MOCK_TENANT_ID,
        title: input.title ?? "Untitled issue",
        updated_at: now,
        updated_by: this.owner,
        version: 1,
      };
      this.workItems.unshift(created);
      this.commentsByWorkItem.set(created.id, []);
      return { json: created, status: 201 };
    }

    const workItemMatch = /^\/v0\/work-items\/([^/]+)$/.exec(path);
    if (workItemMatch) {
      const id = decodeURIComponent(workItemMatch[1]!);
      const index = this.workItems.findIndex((item) => item.id === id);
      if (index < 0)
        return errorJson(404, "WORK_ITEM_NOT_FOUND", "Work item not found");
      if (method === "GET") {
        return { json: this.workItems[index]!, status: 200 };
      }
      if (method === "PATCH") {
        const patch = (body ?? {}) as Partial<MockWorkItem>;
        const updated: MockWorkItem = {
          ...this.workItems[index]!,
          ...patch,
          updated_at: new Date().toISOString(),
          version: this.workItems[index]!.version + 1,
        };
        this.workItems[index] = updated;
        return { json: updated, status: 200 };
      }
    }

    const workItemTransitionMatch =
      /^\/v0\/work-items\/([^/]+)\/transitions$/.exec(path);
    if (workItemTransitionMatch && method === "POST") {
      const id = decodeURIComponent(workItemTransitionMatch[1]!);
      const item = this.workItems.find((candidate) => candidate.id === id);
      if (!item)
        return errorJson(404, "WORK_ITEM_NOT_FOUND", "Work item not found");
      const input = (body ?? {}) as {
        resolution?: "canceled" | "completed";
        state?: MockWorkItem["state"];
        to_state?: MockWorkItem["state"];
        wait_reason?: string;
        wake_source?: string;
      };
      const nextState = input.state ?? input.to_state;
      if (nextState) item.state = nextState;
      if (input.resolution) item.resolution = input.resolution;
      if (input.wait_reason !== undefined) item.wait_reason = input.wait_reason;
      if (input.wake_source !== undefined) item.wake_source = input.wake_source;
      item.updated_at = new Date().toISOString();
      item.version += 1;
      return { json: item, status: 200 };
    }

    const workItemArchiveMatch =
      /^\/v0\/work-items\/([^/]+)\/(archive|unarchive)$/.exec(path);
    if (workItemArchiveMatch && method === "POST") {
      const id = decodeURIComponent(workItemArchiveMatch[1]!);
      const action = workItemArchiveMatch[2]!;
      const item = this.workItems.find((candidate) => candidate.id === id);
      if (!item)
        return errorJson(404, "WORK_ITEM_NOT_FOUND", "Work item not found");
      item.archived_at =
        action === "archive" ? new Date().toISOString() : undefined;
      item.updated_at = new Date().toISOString();
      item.version += 1;
      return { json: item, status: 200 };
    }

    const workItemCommentsMatch = /^\/v0\/work-items\/([^/]+)\/comments$/.exec(
      path,
    );
    if (workItemCommentsMatch) {
      const id = decodeURIComponent(workItemCommentsMatch[1]!);
      const existing = this.commentsByWorkItem.get(id);
      if (!existing)
        return errorJson(404, "WORK_ITEM_NOT_FOUND", "Work item not found");
      if (method === "GET") {
        return { json: page(existing), status: 200 };
      }
      if (method === "POST") {
        const input = (body ?? {}) as { body?: string };
        const now = new Date().toISOString();
        const created: MockComment = {
          author: this.owner,
          body: input.body ?? "",
          created_at: now,
          id: this.#nextId("comment"),
          tenant_id: MOCK_TENANT_ID,
          updated_at: now,
          work_item_id: id,
        };
        existing.push(created);
        return { json: created, status: 201 };
      }
    }

    if (
      /^\/v0\/work-items\/[^/]+\/(timeline|subscriptions)$/.test(path) &&
      method === "GET"
    ) {
      return { json: page([]), status: 200 };
    }

    // Library, Pocket Notes, Wiki, Pinned Widgets, Life Alchemy
    if (
      method === "GET" &&
      path === `/v0/tenants/${MOCK_TENANT_ID}/me/document-tree`
    ) {
      return { json: { items: this.documentTreeNodes }, status: 200 };
    }

    if (
      method === "POST" &&
      path === `/v0/tenants/${MOCK_TENANT_ID}/me/document-folders`
    ) {
      const input = (body ?? {}) as { name?: string; parent_id?: string };
      const now = new Date().toISOString();
      const folder: MockDocumentTreeNode = {
        created_at: now,
        id: this.#nextId("folder"),
        name: input.name || "New Folder",
        node_kind: "folder",
        ...(input.parent_id ? { parent_id: input.parent_id } : {}),
        sort_key: input.name || "New Folder",
        updated_at: now,
      };
      this.documentTreeNodes.push(folder);
      return { json: folder, status: 201 };
    }

    if (
      method === "GET" &&
      (path === `/v0/tenants/${MOCK_TENANT_ID}/me/shared-document-tree` ||
        path === "/v0/library/documents" ||
        path === "/v0/library/documents/search" ||
        path === `/v0/tenants/${MOCK_TENANT_ID}/personal-wiki/documents` ||
        path === `/v0/tenants/${MOCK_TENANT_ID}/memory`)
    ) {
      return { json: page([]), status: 200 };
    }

    if (
      method === "GET" &&
      path === `/v0/tenants/${MOCK_TENANT_ID}/pinned-widgets`
    ) {
      return {
        json: {
          items: [],
          limit: 20,
        },
        status: 200,
      };
    }

    if (
      method === "GET" &&
      path === `/v0/tenants/${MOCK_TENANT_ID}/life-alchemy/overview`
    ) {
      const redact = url.searchParams.get("redact") !== "false";
      return {
        json: {
          redacted: redact,
          sample_preview: true,
          tickets: [],
          undercurrent: {
            evidence_days: 3,
            required_days: 14,
            status: "collecting",
          },
        },
        status: 200,
      };
    }

    if (
      method === "GET" &&
      path === `/v0/tenants/${MOCK_TENANT_ID}/personal-wiki`
    ) {
      return {
        json: {
          created_at: CREATED_AT,
          id: `wiki-${MOCK_TENANT_ID}`,
          owner_actor_id: this.owner.id,
          published_generation: 1,
          state: "idle",
          tenant_id: MOCK_TENANT_ID,
          updated_at: CREATED_AT,
        },
        status: 200,
      };
    }

    if (
      method === "GET" &&
      path === `/v0/tenants/${MOCK_TENANT_ID}/personal-wiki/search`
    ) {
      return {
        json: { items: [], latency_ms: 0, mode: "lexical", reranked: false },
        status: 200,
      };
    }

    if (
      method === "GET" &&
      path === `/v0/tenants/${MOCK_TENANT_ID}/personal-wiki/display-states`
    ) {
      return { json: { states: [] }, status: 200 };
    }

    if (
      method === "GET" &&
      path === `/v0/tenants/${MOCK_TENANT_ID}/personal-wiki/annotations`
    ) {
      return { json: { items: [] }, status: 200 };
    }

    if (
      method === "GET" &&
      path === `/v0/tenants/${MOCK_TENANT_ID}/personal-profile`
    ) {
      return {
        json: {
          current: {
            created_at: CREATED_AT,
            id: "profile-rev-1",
            markdown: "# Profile\n\nFocused on reliable releases.",
            profile: {
              basics: { name: this.owner.display_name, summary: "Builder" },
            },
            prompt_version: "user-profile-v1",
            tenant_id: MOCK_TENANT_ID,
          },
          has_more: false,
          history: [],
        },
        status: 200,
      };
    }

    if (
      method === "GET" &&
      (path === `/v0/tenants/${MOCK_TENANT_ID}/personal-profile-generations` ||
        path === `/v0/tenants/${MOCK_TENANT_ID}/personal-insights`)
    ) {
      return { json: { items: [] }, status: 200 };
    }

    if (
      method === "GET" &&
      path === `/v0/tenants/${MOCK_TENANT_ID}/me/pocket-notes`
    ) {
      const today = new Date().toISOString().slice(0, 10);
      return {
        json: {
          items: this.pocketNoteToday.text
            ? [
                {
                  date: today,
                  text: this.pocketNoteToday.text,
                  updated_at: this.pocketNoteToday.updated_at,
                },
              ]
            : [],
          page: { has_more: false },
          today,
        },
        status: 200,
      };
    }

    if (
      method === "PUT" &&
      path === `/v0/tenants/${MOCK_TENANT_ID}/me/pocket-notes/today`
    ) {
      const input = (body ?? {}) as { text?: string };
      const today = new Date().toISOString().slice(0, 10);
      this.pocketNoteToday = {
        text: input.text ?? "",
        updated_at: new Date().toISOString(),
        version: this.pocketNoteToday.version + 1,
      };
      return {
        json: {
          date: today,
          text: this.pocketNoteToday.text,
          updated_at: this.pocketNoteToday.updated_at,
        },
        status: 200,
      };
    }

    // Bot FM & Briefing
    if (
      method === "GET" &&
      path === `/v0/tenants/${MOCK_TENANT_ID}/voice-companion/briefing-context`
    ) {
      return {
        json: {
          away_recap: [
            {
              room_name: "Release HQ",
              summary: "All E2E checks ready for verification.",
              unread_count: 2,
            },
          ],
          calendar_events: [
            {
              start_time: "09:30",
              title: "Release readiness sync",
            },
          ],
          counts: {
            away_recap: 1,
            calendar_events: 1,
            highlights: 1,
            meeting_follow_ups: 1,
            pocket_notes: 0,
          },
          date_label: "Thursday morning",
          highlights: [
            {
              importance: "high",
              source: "Release HQ",
              summary: "E2E test suite expansion ready.",
            },
          ],
          listener_name: this.owner.display_name,
          meeting_follow_ups: [
            {
              action: "Finalize E2E coverage",
              meeting_title: "Engineering sync",
              status: "open",
            },
          ],
          pocket_notes: [],
        },
        status: 200,
      };
    }

    if (
      method === "POST" &&
      path === `/v0/tenants/${MOCK_TENANT_ID}/voice-companion/barge-in`
    ) {
      const input = (body ?? {}) as { utterance?: string };
      return {
        json: {
          acknowledgement_text: `Got it — following up on: ${input.utterance ?? "your request"}`,
          message_id: this.#nextId("msg-bargein"),
          room_id: MOCK_ANOTHER_ME_ROOM_ID,
        },
        status: 200,
      };
    }

    if (method === "GET" && path === "/v1/voice-companion/voices") {
      return {
        json: {
          assignments: {
            another_me: null,
            co_host: null,
            podcast_host: null,
          },
          profiles: [],
        },
        status: 200,
      };
    }

    if (method === "GET" && path === "/v1/voice-companion/briefings/latest") {
      return { json: { briefing: this.latestBriefing }, status: 200 };
    }

    if (
      method === "POST" &&
      path === "/v1/voice-companion/briefings/generate"
    ) {
      const input = (body ?? {}) as { style?: "duo" | "solo" };
      const briefing = {
        manifest: {
          audioFormat: "script_only",
          chapters: [
            {
              chapterId: "ch-1",
              durationMs: 12_000,
              endMs: 12_000,
              index: 0,
              speaker: "Linger",
              speakerRole: "podcast_host",
              startMs: 0,
              text: "Good morning! Release HQ has one checklist ready for final review.",
              title: "Overnight Recap",
              voiceProfileId: null,
            },
          ],
          createdAt: new Date().toISOString(),
          generatedBy: "deterministic_fallback",
          id: "briefing-e2e-1",
          style: input.style ?? "duo",
          targetDurationSec: 90,
          title: "Morning Commute Briefing",
          totalDurationMs: 12_000,
          voiceProfiles: {
            anotherMeProfileId: null,
            coHostProfileId: null,
            hostProfileId: null,
          },
        },
        playback: {
          chapterIndex: 0,
          kind: "idle",
          playbackRate: 1,
          positionMs: 0,
        },
      };
      this.latestBriefing = briefing;
      return { json: briefing, status: 200 };
    }

    const playbackMatch =
      /^\/v1\/voice-companion\/briefings\/([^/]+)\/playback$/.exec(path);
    if (method === "POST" && playbackMatch) {
      const briefingId = decodeURIComponent(playbackMatch[1]!);
      const input = (body ?? {}) as { action?: string; utterance?: string };
      if (input.action === "barge_in") {
        const handoff = {
          briefingId,
          chapterIndex: 0,
          chapterTitle: "Overnight Recap",
          positionMs: 0,
          userUtterance: input.utterance ?? "",
        };
        return {
          json: {
            handoff,
            playback: {
              chapterIndex: 0,
              handoff,
              kind: "handed_off",
              playbackRate: 1,
              positionMs: 0,
              reason: "barge_in",
            },
          },
          status: 200,
        };
      }
      return {
        json: {
          playback: {
            chapterIndex: 0,
            kind: "paused",
            playbackRate: 1,
            positionMs: 0,
            reason: "barge_in",
          },
        },
        status: 200,
      };
    }

    if (
      method === "GET" &&
      path === "/v1/voice-companion/meeting-coach/state"
    ) {
      return {
        json: {
          cards: [],
          pinnedCardIds: [],
          privacy: {
            asrEndpointHost: "127.0.0.1",
            cloudUploadBlocked: true,
            llmEndpointHost: null,
            localOnly: true,
          },
          quietMode: this.meetingCoachQuietMode,
          windowChunkCount: 0,
        },
        status: 200,
      };
    }

    if (
      method === "POST" &&
      path === "/v1/voice-companion/meeting-coach/mode"
    ) {
      const input = (body ?? {}) as { quietMode?: boolean };
      this.meetingCoachQuietMode = Boolean(input.quietMode);
      return {
        json: { quietMode: this.meetingCoachQuietMode },
        status: 200,
      };
    }

    // Live Studio
    if (
      method === "GET" &&
      path === `/v0/tenants/${MOCK_TENANT_ID}/studio/snapshot`
    ) {
      return {
        json: {
          agents: this.studioAgents,
          generated_at: new Date().toISOString(),
          handoff_edges: [],
          studio_lighting: "day",
        },
        status: 200,
      };
    }

    if (
      method === "GET" &&
      path === `/v0/tenants/${MOCK_TENANT_ID}/studio/timelapse`
    ) {
      const now = new Date();
      const start = new Date(now.getTime() - 8 * 60 * 60 * 1000);
      return {
        json: {
          events: [],
          redacted: url.searchParams.get("redact") !== "false",
          summary: {
            active_duration_sec: 0,
            completed_work_items: 0,
            look_around_sweeps: 0,
            merged_prs: 0,
            quota_waits: 0,
          },
          window_end: now.toISOString(),
          window_start: start.toISOString(),
        },
        status: 200,
      };
    }

    // Settings, Computers, Models, My Rules, Connectors, Search
    if (
      method === "GET" &&
      path === `/v0/tenants/${MOCK_TENANT_ID}/me/proactive-rules`
    ) {
      return {
        json: {
          clues: [],
          divergences: [],
          mandates: [],
          rules: [],
          version: 1,
        },
        status: 200,
      };
    }

    if (
      method === "GET" &&
      path === `/v0/tenants/${MOCK_TENANT_ID}/local-computers`
    ) {
      return { json: { items: this.#computers() }, status: 200 };
    }

    if (
      method === "GET" &&
      path.startsWith(
        `/v0/tenants/${MOCK_TENANT_ID}/local-computers/${MOCK_COMPUTER_ID}/`,
      )
    ) {
      const suffix = path.slice(
        `/v0/tenants/${MOCK_TENANT_ID}/local-computers/${MOCK_COMPUTER_ID}/`
          .length,
      );
      if (suffix === "local-models") {
        return {
          json: {
            available: false,
            computer: {
              computer_id: MOCK_COMPUTER_ID,
              display_name: "Verify Mac",
              status: "online",
            },
            models: [],
            pools: [],
            reason: { code: "TOOL_NOT_INSTALLED" },
            viewer_is_owner: true,
          },
          status: 200,
        };
      }
      if (suffix === "model-source") {
        return {
          json: {
            computer_id: MOCK_COMPUTER_ID,
            online: true,
            status: {
              active_source: "subscription",
              byok_configured: false,
              local_ready: false,
              subscription_ready: true,
            },
            viewer_is_owner: true,
          },
          status: 200,
        };
      }
      if (suffix === "local-gateway") {
        return {
          json: {
            computer_id: MOCK_COMPUTER_ID,
            online: true,
            supported: true,
            status: {
              capabilities: [],
              enabled: false,
              port: 3425,
              probe: { ready: false },
              provider: "extgw-magpie",
            },
            viewer_is_owner: true,
          },
          status: 200,
        };
      }
      if (suffix === "local-gateway/models") {
        return {
          json: {
            computer_id: MOCK_COMPUTER_ID,
            models: [],
            port: 3425,
            port_source: "default",
            provider: "extgw-magpie",
            total: 0,
          },
          status: 200,
        };
      }
      if (suffix === "antigravity-accounts") {
        return {
          json: {
            accounts: [],
            computer_id: MOCK_COMPUTER_ID,
            current_account: {
              present: false,
              storage_mode: "file_store",
            },
            orca_installed: false,
            source: "native_single",
            storage_mode: "file_store",
            viewer_is_owner: true,
          },
          status: 200,
        };
      }
      if (suffix === "privacy-router") {
        return {
          json: {
            classifier_status: {
              active_engine: "l1_only",
              hot_llm_available: false,
              hot_llm_model: "",
            },
            computer_id: MOCK_COMPUTER_ID,
            glossary: [],
            pending_decisions: [],
            policy: {
              block_categories: ["PRIVATE_KEY", "CONTRACT", "SOURCE_CODE"],
              classifier_engine: "l1_only",
              local_classifier_enabled: false,
              max_high_risk_before_block: 0,
              mode: "standard",
            },
            pricing_models: [
              {
                displayName: "GPT-5",
                inputUsdPerMillion: 2.5,
                modelId: "gpt-5",
                outputUsdPerMillion: 10,
              },
            ],
            recent_events: [],
            savings: {
              local_offload_ratio_pct: 0,
              monthKey: "2026-11",
              month_cloud_spent_usd: 0,
              month_saved_usd: 0,
              per_task: [],
              referenceModelId: "gpt-5",
              total_cloud_calls: 0,
              total_escalated_calls: 0,
              total_local_calls: 0,
              total_saved_tokens: 0,
              updated_at: CREATED_AT,
            },
            session_audit: {
              allowed_count: 0,
              blocked_count: 0,
              entity_counts: {},
              last_activity: CREATED_AT,
              pseudonymized_count: 0,
              session_id: "sess-e2e",
              total_masked: 0,
              total_rehydrated: 0,
              total_requests: 0,
            },
          },
          status: 200,
        };
      }
      if (suffix === "system-telemetry") {
        return {
          json: {
            computer_id: MOCK_COMPUTER_ID,
            cpu_percent: 18,
            gpu_percent: 4,
            memory_total_bytes: 32 * 1024 ** 3,
            memory_used_bytes: 12 * 1024 ** 3,
            observed_at: new Date().toISOString(),
            online: true,
            runtime_processes: [],
          },
          status: 200,
        };
      }
      if (suffix === "permissions") {
        return {
          json: { host: "desktop", platform: "darwin", subjects: [] },
          status: 200,
        };
      }
      if (suffix === "browser-connection") {
        return {
          json: { mode: "isolated", platform: "darwin", state: "isolated" },
          status: 200,
        };
      }
      return {
        json: {
          available: false,
          computer_id: MOCK_COMPUTER_ID,
          items: [],
          models: [],
          online: true,
          supported: false,
          viewer_is_owner: true,
        },
        status: 200,
      };
    }

    if (
      method === "GET" &&
      path === `/v0/tenants/${MOCK_TENANT_ID}/voice-media-policy`
    ) {
      return { json: { voice_media_supported: false }, status: 200 };
    }

    if (
      method === "GET" &&
      path === `/v0/tenants/${MOCK_TENANT_ID}/voice-settings`
    ) {
      return {
        json: {
          keep_loaded_seconds: 900,
          language: "auto",
          silence_timeout_seconds: 0,
          speech_provider: "auto",
          tts_auto_read_reply: false,
          tts_coexist_policy: "yield_to_llm",
          tts_engine: "local",
          tts_show_read_button: true,
          tts_speed: 1,
          tts_volume: 100,
          use_gpu: true,
        },
        status: 200,
      };
    }

    if (method === "GET" && path === "/v0/external-apps") {
      return {
        json: {
          apps: [],
          provider_configured: false,
          provider_key: { can_save: true, source: "none" },
        },
        status: 200,
      };
    }

    if (method === "GET" && path === "/v0/external-connections") {
      return { json: { connections: [] }, status: 200 };
    }

    if (
      method === "GET" &&
      path === `/v0/tenants/${MOCK_TENANT_ID}/connectors/google-direct`
    ) {
      return {
        json: {
          auth_mode: "direct_oauth",
          available_scopes: [],
          client_id: "",
          connected: false,
          scopes: [],
          services: [
            {
              composio_connected: false,
              direct_oauth_enabled: false,
              effective_auth_mode: "none",
              scopes: [],
              service: "gmail",
            },
          ],
          status: "unconfigured",
          tenant_id: MOCK_TENANT_ID,
        },
        status: 200,
      };
    }

    if (method === "GET" && path === "/v0/web-search/backends") {
      return {
        json: {
          active_backend: "duckduckgo",
          backends: [
            {
              configured: true,
              description: "Built-in privacy search with no API key required.",
              id: "duckduckgo",
              name: "DuckDuckGo",
              requires_api_key: false,
            },
          ],
        },
        status: 200,
      };
    }

    if (method === "GET" && path === `/v0/tenants/${MOCK_TENANT_ID}/webhooks`) {
      return { json: { items: [] }, status: 200 };
    }

    if (
      method === "GET" &&
      path === `/v0/tenants/${MOCK_TENANT_ID}/messages/search`
    ) {
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      const matched = [...this.messagesByRoom.values()]
        .flat()
        .filter((msg) => msg.raw_message.toLowerCase().includes(q));
      return { json: page(matched), status: 200 };
    }

    if (
      method === "GET" &&
      /^\/v0\/tenants\/[^/]+\/mobile-devices$/.test(path)
    ) {
      return { json: { items: [] }, status: 200 };
    }

    if (
      method === "GET" &&
      /^\/v0\/tenants\/[^/]+\/service-api-keys$/.test(path)
    ) {
      return { json: { items: [] }, status: 200 };
    }

    this.unhandled.push(`${method} ${path}`);
    return { json: { items: [] }, status: 200 };
  }
}

async function fulfill(route: WebRoute, result: RouteOverrideResult) {
  if (result.abort) {
    await route.abort();
    return;
  }
  const status = result.status ?? 200;
  if (result.json !== undefined) {
    const jsonSafe = JSON.parse(JSON.stringify(result.json)) as never;
    await route.fulfill({
      ...(result.headers ? { headers: result.headers } : {}),
      json: jsonSafe,
      status,
    });
    return;
  }
  if (result.body !== undefined) {
    await route.fulfill({
      body: result.body,
      ...(result.contentType ? { contentType: result.contentType } : {}),
      ...(result.headers ? { headers: result.headers } : {}),
      status,
    });
    return;
  }
  await route.fulfill({
    ...(result.headers ? { headers: result.headers } : {}),
    status,
  });
}
