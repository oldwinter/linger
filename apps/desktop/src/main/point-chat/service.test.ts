import { AirgapBlockedError } from "@linger/service-kit/airgap";
import { describe, expect, it, vi } from "vitest";

import type { PointChatEnvelopeV1 } from "../../shared/point-chat.js";
import {
  PointChatService,
  deriveActivityFromPresentationEvents,
  mapRuntimeActivityKind,
  shouldRefreshForSseEvent,
} from "./service.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function sseResponse(chunks: readonly string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

const SAMPLE_ENVELOPE: PointChatEnvelopeV1 = {
  v: 1,
  untrustedScreenContext: true,
  mode: "element",
  app: "Safari",
  label: "Build failed",
  text: "Exit code 2",
};

function makeAgentsFixtures() {
  return {
    anotherMe: {
      agent_actor_id: "actor_am",
      room_id: "room_am",
    },
    agents: {
      items: [
        {
          actor: { id: "actor_am", display_name: "Another Me", kind: "agent" },
          agent_management_id: "mgmt_am",
          avatar_key: "figure:fox:ff8800",
          runtime: {
            model: "localmodels-lib-qwen-vl/qwen2.5-vl-7b",
            placement: {
              type: "local",
              computer_id: "comp_1",
              runtime_type: "pi",
            },
          },
        },
        {
          actor: {
            id: "actor_text",
            display_name: "Local Text",
            kind: "agent",
          },
          agent_management_id: "mgmt_text",
          runtime: {
            model: "localmodels-lib-qwen-text/qwen3-8b",
            placement: {
              type: "local",
              computer_id: "comp_1",
              runtime_type: "pi",
            },
          },
        },
        {
          actor: {
            id: "actor_cloud",
            display_name: "Cloud Coder",
            kind: "agent",
          },
          agent_management_id: "mgmt_cloud",
          runtime: {
            model: "claude-sonnet-4-5",
            placement: {
              type: "local",
              computer_id: "comp_1",
              runtime_type: "claude",
            },
          },
        },
      ],
    },
    computers: {
      items: [
        {
          computer_id: "comp_1",
          display_name: "Studio Mac",
          status: "online",
          runtimes: [
            {
              type: "claude",
              status: "ready",
              models: [{ id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5" }],
            },
          ],
        },
      ],
    },
    localModels: {
      available: true,
      models: [
        {
          model: {
            id: "qwen2.5-vl-7b",
            name: "Qwen 2.5 VL 7B",
            vision: true,
          },
          used_by: [{ agent_id: "actor_am", name: "Another Me" }],
        },
        {
          model: {
            id: "qwen3-8b",
            name: "Qwen 3 8B",
            vision: false,
          },
          used_by: [{ agent_id: "actor_text", name: "Local Text" }],
        },
      ],
    },
  };
}

describe("PointChatService", () => {
  it("resolves agents, local model vision support, and air-gap status with caching", async () => {
    const fixtures = makeAgentsFixtures();
    let airgap = false;
    let clock = 1_000;
    const seenUrls: string[] = [];

    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      seenUrls.push(url);
      if (url.endsWith("/another-me")) return jsonResponse(fixtures.anotherMe);
      if (url.endsWith("/agents")) return jsonResponse(fixtures.agents);
      if (url.endsWith("/local-computers"))
        return jsonResponse(fixtures.computers);
      if (url.endsWith("/local-computers/comp_1/local-models")) {
        return jsonResponse(fixtures.localModels);
      }
      return jsonResponse({}, 404);
    }) as unknown as typeof fetch;

    const service = new PointChatService({
      resolveConfig: () => ({
        serverUrl: "http://127.0.0.1:4100",
        tenantId: "t_1",
      }),
      sessionCookie: async () => "teamhub_session=secret_cookie",
      isAirgapEnabled: () => airgap,
      fetcher,
      now: () => clock,
    });

    const first = await service.resolveAgents();
    expect(first.connected).toBe(true);
    expect(first.signedIn).toBe(true);
    expect(first.agents.map((a) => a.actorId)).toEqual([
      "actor_am",
      "actor_cloud",
      "actor_text",
    ]);
    expect(first.agents[0]).toMatchObject({
      actorId: "actor_am",
      isAnotherMe: true,
      isLocal: true,
      supportsVision: true,
      blockedByAirgap: false,
      modelLabel: "Qwen 2.5 VL 7B",
    });
    expect(first.agents[1]).toMatchObject({
      actorId: "actor_cloud",
      isLocal: false,
      supportsVision: "unknown",
      blockedByAirgap: false,
      modelLabel: "Claude Sonnet 4.5",
    });
    expect(first.agents[2]).toMatchObject({
      actorId: "actor_text",
      isLocal: true,
      supportsVision: false,
      blockedByAirgap: false,
      modelLabel: "Qwen 3 8B",
    });

    // Cached within TTL
    const beforeCached = seenUrls.length;
    await service.resolveAgents();
    expect(seenUrls.length).toBe(beforeCached);

    // Toggling Air-Gap invalidates cache key immediately
    airgap = true;
    const airgapped = await service.resolveAgents();
    expect(seenUrls.length).toBeGreaterThan(beforeCached);
    expect(
      airgapped.agents.find((a) => a.actorId === "actor_cloud")
        ?.blockedByAirgap,
    ).toBe(true);
    expect(
      airgapped.agents.find((a) => a.actorId === "actor_am")?.blockedByAirgap,
    ).toBe(false);

    // Expiring TTL triggers refresh
    clock += 60_000;
    const beforeExpire = seenUrls.length;
    await service.resolveAgents();
    expect(seenUrls.length).toBeGreaterThan(beforeExpire);
  });

  it("creates ephemeral Side Chat without initial_prompt, uploads PNG with idempotency-key, and posts Turn 1", async () => {
    const fixtures = makeAgentsFixtures();
    const calls: {
      url: string;
      method: string;
      headers: Headers;
      body: unknown;
    }[] = [];

    const fetcher = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const method = init?.method ?? "GET";
        const headers = new Headers(init?.headers);
        let parsedBody: unknown = init?.body;
        if (typeof init?.body === "string") {
          parsedBody = JSON.parse(init.body);
        }
        calls.push({ url, method, headers, body: parsedBody });

        if (url.endsWith("/another-me"))
          return jsonResponse(fixtures.anotherMe);
        if (url.endsWith("/agents")) return jsonResponse(fixtures.agents);
        if (url.endsWith("/local-computers"))
          return jsonResponse(fixtures.computers);
        if (url.endsWith("/local-models"))
          return jsonResponse(fixtures.localModels);
        if (url.endsWith("/direct-rooms"))
          return jsonResponse({ id: "room_direct_cloud" });
        if (url.endsWith("/side-chats")) {
          return jsonResponse(
            { id: "sc_42", title: "Safari: Build failed" },
            201,
          );
        }
        if (url.endsWith("/message-attachment-uploads")) {
          return jsonResponse({ id: "upl_png_1" }, 201);
        }
        if (url.endsWith("/messages")) {
          return jsonResponse({ id: "msg_1" }, 201);
        }
        return jsonResponse({}, 404);
      },
    ) as unknown as typeof fetch;

    const service = new PointChatService({
      resolveConfig: () => ({
        serverUrl: "http://127.0.0.1:4100",
        tenantId: "t_1",
      }),
      sessionCookie: async () => "teamhub_session=tok",
      fetcher,
      uuid: () => "uuid-fixed-1",
    });

    const result = await service.startSideChatTurn({
      actorId: "actor_cloud",
      prompt: "Why did this fail?",
      envelope: SAMPLE_ENVELOPE,
      attachment: {
        bytes: new Uint8Array([137, 80, 78, 71]),
        filename: "point-chat-capture.png",
        mediaType: "image/png",
      },
      title: "Safari: Build failed",
    });

    expect(result).toEqual({
      ok: true,
      sideChatId: "sc_42",
      parentRoomId: "room_direct_cloud",
      resolvedActorId: "actor_cloud",
      messageId: "msg_1",
    });

    const directCall = calls.find((c) => c.url.endsWith("/direct-rooms"));
    expect(directCall?.body).toEqual({ peer_actor_id: "actor_cloud" });

    const sideChatCall = calls.find((c) => c.url.endsWith("/side-chats"));
    expect(sideChatCall?.url).toContain(
      "/v0/rooms/room_direct_cloud/side-chats",
    );
    expect(sideChatCall?.body).toEqual({
      ephemeral: true,
      title: "Safari: Build failed",
    });
    expect(
      "target_agent_actor_id" in
        (sideChatCall?.body as Record<string, unknown>),
    ).toBe(false);
    expect(
      (sideChatCall?.body as Record<string, unknown>).initial_prompt,
    ).toBeUndefined();

    const uploadCall = calls.find((c) =>
      c.url.endsWith("/v0/rooms/sc_42/message-attachment-uploads"),
    );
    expect(uploadCall?.headers.get("idempotency-key")).toBe("uuid-fixed-1");
    expect(uploadCall?.body).toBeInstanceOf(FormData);
    expect((uploadCall?.body as FormData).get("filename")).toBe(
      "point-chat-capture.png",
    );
    expect((uploadCall?.body as FormData).get("media_type")).toBe("image/png");

    const messageCall = calls.find((c) =>
      c.url.endsWith("/v0/rooms/sc_42/messages"),
    );
    expect(messageCall?.headers.get("idempotency-key")).toBe("uuid-fixed-1");
    expect(messageCall?.body).toMatchObject({
      attachment_upload_ids: ["upl_png_1"],
    });
    expect(
      (messageCall?.body as { raw_message: string }).raw_message,
    ).toContain("<!-- lingerx:point-chat:v1 ");
    expect(
      (messageCall?.body as { raw_message: string }).raw_message,
    ).toContain("Why did this fail?");
  });

  it("blocks cloud agents in Air-Gapped Mode with 0 outbound calls and allows local agents", async () => {
    const fixtures = makeAgentsFixtures();
    const postCalls: string[] = [];

    const fetcher = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if ((init?.method ?? "GET") !== "GET") postCalls.push(url);
        if (url.endsWith("/another-me"))
          return jsonResponse(fixtures.anotherMe);
        if (url.endsWith("/agents")) return jsonResponse(fixtures.agents);
        if (url.endsWith("/local-computers"))
          return jsonResponse(fixtures.computers);
        if (url.endsWith("/local-models"))
          return jsonResponse(fixtures.localModels);
        if (url.endsWith("/side-chats"))
          return jsonResponse({ id: "sc_local" }, 201);
        if (url.endsWith("/messages"))
          return jsonResponse({ id: "msg_local" }, 201);
        return jsonResponse({}, 404);
      },
    ) as unknown as typeof fetch;

    const service = new PointChatService({
      resolveConfig: () => ({
        serverUrl: "http://127.0.0.1:4100",
        tenantId: "t_1",
      }),
      sessionCookie: async () => "teamhub_session=tok",
      isAirgapEnabled: () => true,
      fetcher,
    });

    const blocked = await service.startSideChatTurn({
      actorId: "actor_cloud",
      prompt: "Explain this",
      envelope: SAMPLE_ENVELOPE,
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.code).toBe("AIRGAP_CLOUD_BLOCKED");
    expect(postCalls).toEqual([]);

    // Text-only local model succeeds on loopback and skips screenshot upload
    const localResult = await service.startSideChatTurn({
      actorId: "actor_am",
      prompt: "Summarize locally",
      envelope: SAMPLE_ENVELOPE,
    });
    expect(localResult.ok).toBe(true);
    expect(localResult.sideChatId).toBe("sc_local");
  });

  it("streams SSE updates, maps incremental runtime-presentation-events, falls back to polling, cancels, promotes, and transcribes WAV", async () => {
    let presentationCall = 0;
    let messagesCall = 0;
    const seenUrls: string[] = [];

    const fetcher = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        seenUrls.push(`${init?.method ?? "GET"} ${url}`);

        if (url.includes("/v0/rooms/sc_9/events?after=0&limit=1")) {
          return jsonResponse({
            items: [],
            latest_room_seq: 3,
            has_more: false,
          });
        }
        if (url.includes("/v0/events?room=sc_9%3A3")) {
          return sseResponse([
            `event: room_event\ndata: ${JSON.stringify({ room_id: "sc_9", room_seq: 4, event_type: "agent_run.status_changed" })}\n\n`,
          ]);
        }
        if (url.endsWith("/v0/rooms/sc_9/messages")) {
          messagesCall += 1;
          return jsonResponse({
            items: [
              {
                id: "m1",
                message_kind: "conversation",
                author: { kind: "human", display_name: "You" },
                raw_message:
                  '<!-- lingerx:point-chat:v1 {"v":1,"untrustedScreenContext":true,"mode":"element","app":"Safari"} -->\n\nExplain',
                created_at: "2026-12-14T00:00:00Z",
              },
              ...(messagesCall >= 2
                ? [
                    {
                      id: "m2",
                      message_kind: "conversation",
                      author: { kind: "agent", display_name: "Another Me" },
                      raw_message: "Here is the explanation.",
                      created_at: "2026-12-14T00:00:02Z",
                    },
                  ]
                : []),
            ],
          });
        }
        if (url.endsWith("/v0/rooms/sc_9/run-statuses")) {
          return jsonResponse({
            items:
              messagesCall < 2
                ? [
                    {
                      run_id: "run_1",
                      room_id: "sc_9",
                      replied: false,
                      status: "active",
                      queued: false,
                    },
                  ]
                : [
                    {
                      run_id: "run_1",
                      room_id: "sc_9",
                      replied: true,
                      status: "completed",
                    },
                  ],
          });
        }
        if (
          url.includes("/v0/rooms/sc_9/runs/run_1/runtime-presentation-events")
        ) {
          presentationCall += 1;
          return jsonResponse({
            published_through_ordinal: String(presentationCall * 2),
            has_more: false,
            items: [
              {
                event_ordinal: String(presentationCall * 2),
                segment_id: "seg_1",
                event: {
                  type: "activity.started",
                  activity_id: "act_1",
                  kind: "search",
                  title: "Searching docs",
                },
              },
            ],
          });
        }
        if (url.endsWith("/v0/rooms/sc_9/runs/run_1/cancel")) {
          return jsonResponse({}, 200);
        }
        if (url.endsWith("/v0/rooms/room_am/side-chats/sc_9")) {
          return jsonResponse({ id: "sc_9" }, 200);
        }
        if (url.endsWith("/v1/voice-companion/audio/transcribe")) {
          return jsonResponse({ transcript: "What does this button do?" }, 200);
        }
        return jsonResponse({}, 404);
      },
    ) as unknown as typeof fetch;

    const service = new PointChatService({
      resolveConfig: () => ({
        serverUrl: "http://127.0.0.1:4100",
        tenantId: "t_1",
      }),
      sessionCookie: async () => "teamhub_session=tok",
      fetcher,
      pollIntervalMs: 30,
    });

    const snapshots: unknown[] = [];
    const abort = new AbortController();
    const watchPromise = service.watchSideChat({
      sideChatId: "sc_9",
      signal: abort.signal,
      onUpdate: (snap) => {
        snapshots.push(snap);
        if (snap.messages.some((m) => m.role === "agent")) {
          abort.abort();
        }
      },
    });
    await watchPromise;

    expect(snapshots.length).toBeGreaterThanOrEqual(2);
    expect(
      (
        snapshots[0] as {
          activeRun?: { activityKind: string; activityLabel: string };
        }
      ).activeRun,
    ).toMatchObject({
      activityKind: "search",
      activityLabel: "Searching docs",
    });
    const last = snapshots[snapshots.length - 1] as {
      messages: {
        role: string;
        body: string;
        captureSummary?: { appName: string };
      }[];
      activeRun: unknown;
    };
    expect(last.activeRun).toBeNull();
    expect(last.messages[0]?.body).toBe("Explain");
    expect(last.messages[0]?.captureSummary?.appName).toBe("Safari");
    expect(last.messages[1]?.body).toBe("Here is the explanation.");
    expect(seenUrls.some((u) => u.includes("after=0&limit=200"))).toBe(true);

    expect(await service.cancelRun("sc_9", "run_1")).toBe(true);
    expect(
      await service.promoteSideChat({
        parentRoomId: "room_am",
        sideChatId: "sc_9",
      }),
    ).toEqual({ ok: true });

    const stt = await service.transcribeWav({
      audioWavBase64:
        "UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=",
      language: "en",
    });
    expect(stt).toEqual({ ok: true, transcript: "What does this button do?" });

    // Unit-check mapping across all runtime activity kinds
    expect(mapRuntimeActivityKind("file_change")).toBe("file_change");
    expect(mapRuntimeActivityKind("browse")).toBe("browse");
    expect(mapRuntimeActivityKind("delegation")).toBe("delegation");
    expect(mapRuntimeActivityKind("image")).toBe("image");
    expect(mapRuntimeActivityKind("command")).toBe("command");
    expect(
      deriveActivityFromPresentationEvents([
        {
          event_ordinal: "1",
          segment_id: "s1",
          event: {
            type: "status.changed",
            status: "queued",
            stage: "loading_local_model",
          },
        },
        {
          event_ordinal: "2",
          segment_id: "s1",
          event: {
            type: "activity.started",
            activity_id: "a1",
            kind: "read",
            title: "Reading config.ts",
          },
        },
        {
          event_ordinal: "3",
          segment_id: "s1",
          event: {
            type: "activity.updated",
            activity_id: "a1",
            detail: "Reading line 42",
          },
        },
      ]),
    ).toEqual({ kind: "read", label: "Reading line 42" });
  });

  it("sends request_id on cancelRun, fails closed in Air-Gap for unresolved agents, clears screenshotAttached on upload failure, matches TeamHub SSE events, ignores stale run failures, and truncates emoji titles safely", async () => {
    const fixtures = makeAgentsFixtures();
    let cancelBody: unknown = null;
    let postedBody: Record<string, unknown> | null = null;
    let postedTitle = "";
    let airgap = true;

    const fetcher = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.endsWith("/another-me"))
          return jsonResponse(fixtures.anotherMe);
        if (url.endsWith("/agents")) return jsonResponse(fixtures.agents);
        if (url.endsWith("/local-computers"))
          return jsonResponse(fixtures.computers);
        if (url.endsWith("/local-computers/comp_1/local-models")) {
          return jsonResponse(fixtures.localModels);
        }
        const bodyText = typeof init?.body === "string" ? init.body : "{}";
        if (url.endsWith("/side-chats")) {
          const parsed = JSON.parse(bodyText) as {
            title?: string;
          };
          postedTitle = parsed.title ?? "";
          return jsonResponse({ id: "sc_local" }, 201);
        }
        if (url.endsWith("/message-attachment-uploads")) {
          return jsonResponse({ error: "upload_failed" }, 500);
        }
        if (url.endsWith("/messages") && init?.method === "POST") {
          postedBody = JSON.parse(bodyText) as Record<string, unknown>;
          return jsonResponse({ id: "msg_local" }, 201);
        }
        if (url.endsWith("/messages")) {
          return jsonResponse({ items: [] });
        }
        if (url.endsWith("/runs/run_77/cancel")) {
          cancelBody = JSON.parse(bodyText);
          return jsonResponse({ run_id: "run_77", status: "canceled" }, 200);
        }
        if (url.endsWith("/run-statuses")) {
          return jsonResponse({
            items: [
              {
                run_id: "run_old_failed",
                room_id: "sc_local",
                replied: false,
                status: "aborted",
                created_at: "2026-12-14T00:00:01Z",
                updated_at: "2026-12-14T00:00:02Z",
                failure: { code: "OLD_ERR", detail: "Turn 1 failed" },
              },
              {
                run_id: "run_new_ok",
                room_id: "sc_local",
                replied: true,
                status: "completed",
                created_at: "2026-12-14T00:01:01Z",
                updated_at: "2026-12-14T00:01:05Z",
              },
            ],
          });
        }
        return jsonResponse({}, 404);
      },
    ) as unknown as typeof fetch;

    const service = new PointChatService({
      resolveConfig: () => ({
        serverUrl: "http://127.0.0.1:4100",
        tenantId: "t_1",
      }),
      sessionCookie: async () => "teamhub_session=tok",
      isAirgapEnabled: () => airgap,
      fetcher,
      uuid: () => "req-cancel-1",
    });

    // P0-2: cancelRun MUST send JSON `{ request_id }`
    expect(await service.cancelRun("sc_local", "run_77")).toBe(true);
    expect(cancelBody).toEqual({ request_id: "req-cancel-1" });

    // P0-3: Air-Gap fails CLOSED when actorId is unknown / unresolved (both Turn 1 and follow-up)
    const blockedStart = await service.startSideChatTurn({
      actorId: "actor_unknown_cloud",
      prompt: "Leak this",
      envelope: SAMPLE_ENVELOPE,
      attachment: {
        bytes: new Uint8Array([1, 2, 3]),
        filename: "cap.png",
        mediaType: "image/png",
      },
    });
    expect(blockedStart.ok).toBe(false);
    expect(blockedStart.code).toBe("AIRGAP_CLOUD_BLOCKED");

    const blockedFollowUp = await service.sendFollowUpTurn({
      sideChatId: "sc_local",
      actorId: "actor_unknown_cloud",
      prompt: "Follow-up leak",
      envelope: SAMPLE_ENVELOPE,
    });
    expect(blockedFollowUp.ok).toBe(false);
    expect(blockedFollowUp.code).toBe("AIRGAP_CLOUD_BLOCKED");

    // P2-1 + P1-5: Failed upload clears screenshotAttached even when input.envelope had true;
    // emoji title truncates safely at 120 code points with zero lone surrogates.
    airgap = false;
    service.invalidateCache();
    const emojiTitle = "\u{1F680}".repeat(130);
    const localStart = await service.startSideChatTurn({
      actorId: "actor_am",
      prompt: "Check icon",
      envelope: { ...SAMPLE_ENVELOPE, screenshotAttached: true },
      attachment: {
        bytes: new Uint8Array([137, 80, 78, 71]),
        filename: "cap.png",
        mediaType: "image/png",
      },
      title: emojiTitle,
    });
    expect(localStart.ok).toBe(true);
    expect(Array.from(postedTitle).length).toBe(120);
    expect(/[\uD800-\uDFFF]/u.test(postedTitle)).toBe(false);
    const rawPosted = postedBody as { raw_message?: string } | null;
    expect(String(rawPosted?.raw_message)).not.toContain(
      '"screenshotAttached":true',
    );

    // P1-1: TeamHub SSE event names & resource.invalidated matching + latest-run failure isolation
    expect(shouldRefreshForSseEvent("stream.resync", "{}", "sc_local")).toBe(
      true,
    );
    expect(
      shouldRefreshForSseEvent(
        "room.event",
        JSON.stringify({ room_id: "sc_local", room_seq: 5 }),
        "sc_local",
      ),
    ).toBe(true);
    expect(
      shouldRefreshForSseEvent(
        "room.event",
        JSON.stringify({ room_id: "other_room", room_seq: 5 }),
        "sc_local",
      ),
    ).toBe(false);
    expect(
      shouldRefreshForSseEvent(
        "resource.invalidated",
        JSON.stringify({ resource: "room_run_status", id: "sc_local" }),
        "sc_local",
      ),
    ).toBe(true);
    expect(
      shouldRefreshForSseEvent(
        "resource.invalidated",
        JSON.stringify({ resource: "room_run_status", id: "other_room" }),
        "sc_local",
      ),
    ).toBe(false);

    const snap = await service.fetchSnapshot("sc_local", new Map(), new Map());
    expect(snap?.activeRun).toBeNull();
    expect(snap?.error).toBeNull();
  });

  it("Round 2 P1-7 + P1-4: blocks another-me when absent from /agents under Air-Gap, rejects pi-default resolving to BYOK, and honors beforeStep abort mid-submit", async () => {
    const postUrls: string[] = [];
    let airgap = true;

    const fetcher = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const method = init?.method ?? "GET";
        if (method === "POST") postUrls.push(url);

        if (url.endsWith("/another-me")) {
          // another-me points to actor_missing_am (NOT in /agents!)
          return jsonResponse({
            agent_actor_id: "actor_missing_am",
            room_id: "room_missing_am",
          });
        }
        if (url.endsWith("/agents")) {
          return jsonResponse({
            items: [
              {
                actor: {
                  id: "actor_local_only",
                  display_name: "Local Only",
                  kind: "agent",
                },
                agent_management_id: "mgmt_local",
                runtime: {
                  model: "localmodels-lib-qwen/qwen3-8b",
                  placement: {
                    type: "local",
                    computer_id: "comp_1",
                    runtime_type: "pi",
                  },
                },
              },
              {
                actor: {
                  id: "actor_pi_byok",
                  display_name: "Pi Default BYOK",
                  kind: "agent",
                },
                agent_management_id: "mgmt_pi_byok",
                runtime: {
                  model: "pi-default",
                  placement: {
                    type: "local",
                    computer_id: "comp_1",
                    runtime_type: "pi",
                  },
                },
              },
            ],
          });
        }
        if (url.endsWith("/local-computers")) {
          return jsonResponse({
            items: [
              {
                computer_id: "comp_1",
                display_name: "Mac",
                status: "online",
                runtimes: [
                  {
                    type: "pi",
                    status: "ready",
                    models: [
                      { id: "localmodels-byok/gpt-5", is_default: true },
                      {
                        id: "localmodels-lib-qwen/qwen3-8b",
                        is_default: false,
                      },
                    ],
                  },
                ],
              },
            ],
          });
        }
        if (url.endsWith("/local-computers/comp_1/local-models")) {
          return jsonResponse({
            available: true,
            models: [
              {
                model: { id: "qwen3-8b", name: "Qwen3 8B", vision: true },
                // Stale used_by still includes actor_pi_byok
                used_by: [{ agent_id: "actor_pi_byok", name: "Pi Default" }],
              },
            ],
          });
        }
        if (url.endsWith("/direct-rooms")) {
          return jsonResponse({ id: "room_direct_local" });
        }
        if (url.endsWith("/side-chats")) {
          return jsonResponse({ id: "sc_abort_test" }, 201);
        }
        if (url.endsWith("/message-attachment-uploads")) {
          return jsonResponse({ id: "upl_1" }, 201);
        }
        if (url.endsWith("/messages")) {
          return jsonResponse({ id: "msg_1" }, 201);
        }
        return jsonResponse({}, 404);
      },
    ) as unknown as typeof fetch;

    const service = new PointChatService({
      resolveConfig: () => ({
        serverUrl: "http://127.0.0.1:4100",
        tenantId: "t_1",
      }),
      sessionCookie: async () => "teamhub_session=tok",
      isAirgapEnabled: () => airgap,
      fetcher,
    });

    // 1. another-me is absent from /agents -> MUST NOT pass Air-Gap using agents[0]
    const amRes = await service.startSideChatTurn({
      actorId: "another-me",
      prompt: "Hello",
      envelope: SAMPLE_ENVELOPE,
    });
    expect(amRes.ok).toBe(false);
    expect(amRes.code).toBe("AIRGAP_CLOUD_BLOCKED");
    expect(postUrls).toEqual([]);

    // 2. actor_pi_byok has pi-default resolving to localmodels-byok/gpt-5 despite stale used_by -> BLOCKED
    const byokRes = await service.startSideChatTurn({
      actorId: "actor_pi_byok",
      prompt: "Hello",
      envelope: SAMPLE_ENVELOPE,
    });
    expect(byokRes.ok).toBe(false);
    expect(byokRes.code).toBe("AIRGAP_CLOUD_BLOCKED");
    expect(postUrls).toEqual([]);

    // 3. P1-4: beforeStep returning allow:false after create_side_chat prevents attachment upload AND message POST
    airgap = false;
    service.invalidateCache();
    const aborted = await service.startSideChatTurn({
      actorId: "actor_local_only",
      prompt: "Send it",
      envelope: SAMPLE_ENVELOPE,
      attachment: {
        bytes: new Uint8Array([137, 80, 78, 71]),
        filename: "cap.png",
        mediaType: "image/png",
      },
      beforeStep: (step) =>
        step === "upload_attachment"
          ? {
              allow: false,
              code: "PRIVACY_EXCLUSION_BLOCKED",
              error: "Blocked mid-flight",
            }
          : { allow: true },
    });
    expect(aborted.ok).toBe(false);
    expect(aborted.code).toBe("PRIVACY_EXCLUSION_BLOCKED");
    expect(
      postUrls.some((u) => u.endsWith("/message-attachment-uploads")),
    ).toBe(false);
    expect(postUrls.some((u) => u.endsWith("/messages"))).toBe(false);
  });

  it("Round 3 P1-4 + P1-6 + P1-7: aborts post-auth upload and pocket-note PUT on rule change, rejects missing non-Air-Gap target, bypasses 15s cache under Air-Gap, and aborts mid-flight Air-Gap toggle", async () => {
    let airgap = true;
    let clock = 1_000;
    let actorAModel = "localmodels-lib-qwen/qwen3-8b";
    let emptyAgents = false;
    let anotherMePresent = true;
    let authDelayGate: (() => void) | undefined;
    let delayNextCookie = false;
    const postUrls: string[] = [];
    const putUrls: string[] = [];
    let noteAttempts = 0;

    const fetcher = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const method = init?.method ?? "GET";
        if (method === "POST") postUrls.push(url);
        if (method === "PUT") putUrls.push(url);
        if (url.endsWith("/another-me")) {
          return jsonResponse(
            anotherMePresent
              ? { agent_actor_id: "actor_a", room_id: "room_a" }
              : {},
          );
        }
        if (url.endsWith("/agents")) {
          if (emptyAgents) return jsonResponse({ items: [] });
          return jsonResponse({
            items: [
              {
                actor: {
                  id: "actor_b",
                  display_name: "Local B",
                  kind: "agent",
                },
                runtime: {
                  model: "localmodels-lib-qwen/qwen3-8b",
                  placement: {
                    type: "local",
                    computer_id: "comp_1",
                    runtime_type: "pi",
                  },
                },
              },
              {
                actor: {
                  id: "actor_a",
                  display_name: "Agent A",
                  kind: "agent",
                },
                runtime: {
                  model: actorAModel,
                  placement: {
                    type: "local",
                    computer_id: "comp_1",
                    runtime_type: "pi",
                  },
                },
              },
            ],
          });
        }
        if (url.endsWith("/local-computers")) {
          return jsonResponse({
            items: [
              {
                computer_id: "comp_1",
                status: "online",
                runtimes: [
                  {
                    type: "pi",
                    models: [
                      { id: "localmodels-lib-qwen/qwen3-8b", isDefault: true },
                    ],
                  },
                ],
              },
            ],
          });
        }
        if (url.endsWith("/local-computers/comp_1/local-models")) {
          return jsonResponse({
            available: true,
            models: [
              {
                model: { id: "qwen3-8b", name: "Qwen3 8B", vision: true },
                used_by: [{ agent_id: "actor_a", name: "Agent A" }],
              },
            ],
          });
        }
        if (url.endsWith("/direct-rooms")) {
          return jsonResponse({ id: "room_direct" });
        }
        if (url.endsWith("/side-chats")) {
          return jsonResponse({ id: "sc_live_1" }, 201);
        }
        if (url.endsWith("/message-attachment-uploads")) {
          return jsonResponse({ id: "upl_live_1" }, 201);
        }
        if (url.endsWith("/messages")) {
          return jsonResponse({ id: "msg_live_1" }, 201);
        }
        if (url.endsWith("/me/pocket-notes")) {
          noteAttempts += 1;
          return jsonResponse({ today: "2026-12-21", items: [] });
        }
        if (url.endsWith("/me/pocket-notes/today")) {
          return jsonResponse(
            noteAttempts === 1
              ? { error: "conflict" }
              : { date: "2026-12-21", updated_at: "t2" },
            noteAttempts === 1 ? 409 : 200,
          );
        }
        return jsonResponse({}, 404);
      },
    ) as unknown as typeof fetch;

    const service = new PointChatService({
      resolveConfig: () => ({
        serverUrl: "http://127.0.0.1:4100",
        tenantId: "t_1",
      }),
      sessionCookie: async () => {
        if (delayNextCookie) {
          delayNextCookie = false;
          await new Promise<void>((resolve) => {
            authDelayGate = resolve;
          });
        }
        return "teamhub_session=tok";
      },
      isAirgapEnabled: () => airgap,
      fetcher,
      now: () => clock,
    });

    // 1. P1-7: Prime catalog while actor_a is local; 5s later (inside 15s TTL) actor_a switches to BYOK!
    await service.resolveAgents();
    clock += 5_000;
    actorAModel = "localmodels-byok/gpt-5";
    const freshBlocked = await service.startSideChatTurn({
      actorId: "actor_a",
      prompt: "Should bypass 15s cache",
      envelope: SAMPLE_ENVELOPE,
    });
    expect(freshBlocked).toMatchObject({
      ok: false,
      code: "AIRGAP_CLOUD_BLOCKED",
    });
    expect(postUrls).toEqual([]);

    // 2. P1-7: Follow-up locked to actor_a (now BYOK) when another-me alias is gone and actor_b is local first MUST block!
    anotherMePresent = false;
    const followBlocked = await service.sendFollowUpTurn({
      sideChatId: "sc_old_a",
      actorId: "actor_a",
      prompt: "Follow-up to A",
    });
    expect(followBlocked).toMatchObject({
      ok: false,
      code: "AIRGAP_CLOUD_BLOCKED",
    });
    expect(postUrls).toEqual([]);

    // 3. P1-6: Non-Air-Gap with empty catalog or missing explicit target MUST reject AGENT_UNAVAILABLE with 0 POSTs!
    airgap = false;
    emptyAgents = true;
    service.invalidateCache();
    const missingNonAirgap = await service.startSideChatTurn({
      actorId: "actor_missing",
      prompt: "Hello",
      envelope: SAMPLE_ENVELOPE,
    });
    expect(missingNonAirgap).toMatchObject({
      ok: false,
      code: "AGENT_UNAVAILABLE",
    });
    expect(postUrls).toEqual([]);

    // 4. P1-7: Mid-flight Air-Gap toggle ON after createSideChat MUST abort uploadAttachment and postMessage!
    emptyAgents = false;
    actorAModel = "localmodels-byok/gpt-5";
    service.invalidateCache();
    const midAirgap = await service.startSideChatTurn({
      actorId: "actor_a",
      prompt: "Mid flight airgap",
      envelope: SAMPLE_ENVELOPE,
      attachment: {
        bytes: new Uint8Array([1, 2, 3, 4, 5, 6]),
        filename: "cap.png",
        mediaType: "image/png",
      },
      beforeStep: (step) => {
        if (step === "upload_attachment") {
          airgap = true;
        }
        return { allow: true };
      },
    });
    expect(midAirgap).toMatchObject({
      ok: false,
      code: "AIRGAP_CLOUD_BLOCKED",
    });
    expect(
      postUrls.some((u) => u.endsWith("/message-attachment-uploads")),
    ).toBe(false);
    expect(postUrls.some((u) => u.endsWith("/messages"))).toBe(false);

    // 5. P1-4: Post-auth upload guard aborts if privacy flips while awaiting sessionCookie inside uploadAttachment!
    airgap = false;
    let blockUploadAfterAuth = false;
    delayNextCookie = true;
    const uploadPromise = service.uploadAttachment(
      "sc_live_1",
      {
        bytes: new Uint8Array([1, 2, 3, 4, 5, 6]),
        filename: "cap.png",
        mediaType: "image/png",
      },
      () =>
        blockUploadAfterAuth
          ? {
              allow: false,
              code: "PRIVACY_EXCLUSION_BLOCKED",
              error: "Blocked while awaiting auth",
            }
          : { allow: true },
    );
    await Promise.resolve();
    blockUploadAfterAuth = true;
    authDelayGate?.();
    const uploadRes = await uploadPromise;
    expect(uploadRes).toMatchObject({
      ok: false,
      code: "PRIVACY_EXCLUSION_BLOCKED",
    });
    expect(
      postUrls.some((u) => u.endsWith("/message-attachment-uploads")),
    ).toBe(false);

    // 6. P1-4: appendPocketNote aborts on 409 retry when privacy rule flips before second PUT!
    let allowNote = true;
    let checkCalls = 0;
    const noteRes = await service.appendPocketNote("Captured line", () => {
      checkCalls += 1;
      // Call 1: pre-auth, Call 2: pre-GET #1, Call 3: pre-PUT #1 (gets 409), Call 4: pre-GET #2 -> flip off!
      if (checkCalls >= 4) allowNote = false;
      return allowNote ? { allow: true } : { allow: false, error: "Blocked" };
    });
    expect(noteRes).toMatchObject({ ok: false, code: "PRIVACY_BLOCKED" });
    expect(putUrls).toHaveLength(1);
  });

  it("Round 4 closure: non-Air-Gap explicit target bypasses 15s cache, sessionCookie rejection returns structured error, Air-Gap forces fresh catalog on every write & fails closed on refresh error, and missing computer_id never guesses sole computer", async () => {
    let clock = 500_000;
    let airgap = false;
    let includeExplicitActor = true;
    let actorAModel = "qwen3-8b";
    let throwOnAgentsFetch = false;
    let rejectCookie = false;
    const postUrls: string[] = [];

    const fetcher = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const method = init?.method ?? "GET";
        if (method === "POST") postUrls.push(url);
        if (url.endsWith("/another-me")) {
          return jsonResponse({
            agent_actor_id: "actor_a",
            room_id: "room_am",
          });
        }
        if (url.endsWith("/agents")) {
          if (throwOnAgentsFetch) {
            throw new Error("network down during airgap write");
          }
          const items = [
            {
              actor: { id: "actor_a", display_name: "Agent A" },
              runtime: {
                model: actorAModel,
                placement: {
                  runtime_type: "pi",
                  computer_id: "comp_1",
                },
              },
            },
            {
              actor: { id: "actor_no_comp", display_name: "Unplaced Pi" },
              runtime: {
                model: "qwen3-8b",
                placement: {
                  runtime_type: "pi",
                },
              },
            },
            ...(includeExplicitActor
              ? [
                  {
                    actor: {
                      id: "actor_explicit",
                      display_name: "Explicit Agent",
                    },
                    runtime: {
                      model: "gpt-5",
                      placement: {
                        runtime_type: "pi",
                        computer_id: "comp_1",
                      },
                    },
                  },
                ]
              : []),
          ];
          return jsonResponse({ items });
        }
        if (url.endsWith("/local-computers")) {
          return jsonResponse({
            items: [{ computer_id: "comp_1", status: "online", runtimes: [] }],
          });
        }
        if (url.endsWith("/local-computers/comp_1/local-models")) {
          return jsonResponse({
            available: true,
            models: [
              {
                model: { id: "qwen3-8b", name: "Qwen3 8B", vision: true },
                used_by: [
                  { agent_id: "actor_a", name: "Agent A" },
                  { agent_id: "actor_no_comp", name: "Unplaced Pi" },
                ],
              },
            ],
          });
        }
        if (url.endsWith("/direct-rooms")) {
          return jsonResponse({ id: "room_direct" });
        }
        if (url.endsWith("/side-chats")) {
          return jsonResponse({ id: "sc_r4" }, 201);
        }
        if (url.endsWith("/message-attachment-uploads")) {
          return jsonResponse({ id: "upl_r4" }, 201);
        }
        if (url.endsWith("/messages")) {
          return jsonResponse({ id: "msg_r4" }, 201);
        }
        return jsonResponse({}, 404);
      },
    ) as unknown as typeof fetch;

    const service = new PointChatService({
      resolveConfig: () => ({
        serverUrl: "http://127.0.0.1:4100",
        tenantId: "t_r4",
      }),
      sessionCookie: async () => {
        if (rejectCookie) throw new Error("keychain locked");
        return "teamhub_session=tok";
      },
      isAirgapEnabled: () => airgap,
      fetcher,
      now: () => clock,
    });

    // 1. P1-7: Agent missing computer_id with sole computer + Pi used_by MUST NOT be classified as local!
    const initialCtx = await service.resolveAgents();
    const unplaced = initialCtx.agents.find(
      (a) => a.actorId === "actor_no_comp",
    );
    expect(unplaced?.isLocal).toBe(false);

    // 2. P1-6: Non-Air-Gap explicit target deleted 5s later (inside 15s TTL) forces refresh & rejects AGENT_UNAVAILABLE!
    clock += 5_000;
    includeExplicitActor = false;
    const deletedRes = await service.startSideChatTurn({
      actorId: "actor_explicit",
      explicitTarget: true,
      prompt: "Run on deleted target",
      envelope: SAMPLE_ENVELOPE,
    });
    expect(deletedRes).toMatchObject({ ok: false, code: "AGENT_UNAVAILABLE" });
    expect(postUrls).toEqual([]);

    // 3. P1-6: sessionCookie rejection returns structured error instead of rejecting promise
    rejectCookie = true;
    const cookieStart = await service.startSideChatTurn({
      actorId: "actor_a",
      prompt: "Hello",
      envelope: SAMPLE_ENVELOPE,
    });
    expect(cookieStart).toMatchObject({ ok: false, code: "AUTH_FAILED" });
    const cookieFollow = await service.sendFollowUpTurn({
      sideChatId: "sc_r4",
      actorId: "actor_a",
      prompt: "Follow up",
    });
    expect(cookieFollow).toMatchObject({ ok: false, code: "AUTH_FAILED" });
    rejectCookie = false;

    // 4. P1-7: Under Air-Gap, switching actor_a to BYOK AFTER createSideChat (with fresh cache NOT invalidated!)
    // MUST abort uploadAttachment and postMessage with 0 upload/message POSTs!
    airgap = true;
    actorAModel = "qwen3-8b";
    postUrls.length = 0;
    const midByok = await service.startSideChatTurn({
      actorId: "actor_a",
      prompt: "Switch to BYOK after create",
      envelope: SAMPLE_ENVELOPE,
      attachment: {
        bytes: new Uint8Array([1, 2, 3, 4, 5, 6]),
        filename: "shot.png",
        mediaType: "image/png",
      },
      beforeStep: (step) => {
        if (step === "upload_attachment") {
          // Do NOT call invalidateCache() — proves #verifyLiveAirgapBeforeWrite ignores TTL cache!
          actorAModel = "localmodels-byok/gpt-5";
        }
        return { allow: true };
      },
    });
    expect(midByok).toMatchObject({ ok: false, code: "AIRGAP_CLOUD_BLOCKED" });
    expect(
      postUrls.some((u) => u.endsWith("/message-attachment-uploads")),
    ).toBe(false);
    expect(postUrls.some((u) => u.endsWith("/messages"))).toBe(false);

    // 5. P1-7: Under Air-Gap, catalog refresh throwing AFTER createSideChat MUST fail closed (never reuse stale cache)!
    actorAModel = "qwen3-8b";
    postUrls.length = 0;
    const midThrow = await service.startSideChatTurn({
      actorId: "actor_a",
      prompt: "Catalog throws after create",
      envelope: SAMPLE_ENVELOPE,
      attachment: {
        bytes: new Uint8Array([1, 2, 3, 4, 5, 6]),
        filename: "shot.png",
        mediaType: "image/png",
      },
      beforeStep: (step) => {
        if (step === "upload_attachment") {
          throwOnAgentsFetch = true;
        }
        return { allow: true };
      },
    });
    throwOnAgentsFetch = false;
    expect(midThrow).toMatchObject({ ok: false, code: "AIRGAP_CLOUD_BLOCKED" });
    expect(
      postUrls.some((u) => u.endsWith("/message-attachment-uploads")),
    ).toBe(false);
    expect(postUrls.some((u) => u.endsWith("/messages"))).toBe(false);
  });

  it("Round 5 P1-7: hard-aborts turn when pre-upload resolveAgents rejects or resolveConfig throws NOT_CONNECTED, while pure upload HTTP 500 still degrades softly", async () => {
    let airgap = true;
    let throwConfigNext = false;
    let uploadHttpStatus = 201;
    const postUrls: string[] = [];

    const fetcher = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if ((init?.method ?? "GET") === "POST") postUrls.push(url);
        if (url.endsWith("/another-me")) {
          return jsonResponse({
            agent_actor_id: "actor_a",
            room_id: "room_am",
          });
        }
        if (url.endsWith("/agents")) {
          return jsonResponse({
            items: [
              {
                actor: { id: "actor_a", display_name: "Agent A" },
                runtime: {
                  model: "qwen3-8b",
                  placement: { runtime_type: "pi", computer_id: "comp_1" },
                },
              },
            ],
          });
        }
        if (url.endsWith("/local-computers")) {
          return jsonResponse({
            items: [{ computer_id: "comp_1", status: "online", runtimes: [] }],
          });
        }
        if (url.endsWith("/local-computers/comp_1/local-models")) {
          return jsonResponse({
            available: true,
            models: [
              {
                model: { id: "qwen3-8b", name: "Qwen3 8B", vision: true },
                used_by: [{ agent_id: "actor_a", name: "Agent A" }],
              },
            ],
          });
        }
        if (url.endsWith("/side-chats")) {
          return jsonResponse({ id: "sc_r5" }, 201);
        }
        if (url.endsWith("/message-attachment-uploads")) {
          return jsonResponse(
            uploadHttpStatus === 201 ? { id: "upl_r5" } : { error: "boom" },
            uploadHttpStatus,
          );
        }
        if (url.endsWith("/messages")) {
          return jsonResponse({ id: "msg_r5" }, 201);
        }
        return jsonResponse({}, 404);
      },
    ) as unknown as typeof fetch;

    const service = new PointChatService({
      resolveConfig: () => {
        if (throwConfigNext) {
          throwConfigNext = false;
          throw new Error("config read failed once");
        }
        return {
          serverUrl: "http://127.0.0.1:4100",
          tenantId: "t_r5",
        };
      },
      sessionCookie: async () => "teamhub_session=tok",
      isAirgapEnabled: () => airgap,
      fetcher,
    });

    const sampleAttachment = {
      bytes: new Uint8Array([1, 2, 3, 4, 5, 6]),
      filename: "cap.png",
      mediaType: "image/png" as const,
    };

    // 1. Pre-upload resolveAgents single rejection MUST hard-abort startSideChatTurn & sendFollowUpTurn (0 /messages POSTs!)
    const origResolveAgents = service.resolveAgents.bind(service);
    let rejectResolveAgentsOnce = false;
    vi.spyOn(service, "resolveAgents").mockImplementation(async (opts) => {
      if (rejectResolveAgentsOnce) {
        rejectResolveAgentsOnce = false;
        throw new Error("transient catalog reject before upload");
      }
      return origResolveAgents(opts);
    });

    postUrls.length = 0;
    const startRejectRes = await service.startSideChatTurn({
      actorId: "actor_a",
      prompt: "Start with pre-upload resolveAgents reject",
      envelope: SAMPLE_ENVELOPE,
      attachment: sampleAttachment,
      beforeStep: (step) => {
        if (step === "upload_attachment") {
          rejectResolveAgentsOnce = true;
        }
        return { allow: true };
      },
    });
    expect(startRejectRes).toMatchObject({
      ok: false,
      code: "AIRGAP_CLOUD_BLOCKED",
    });
    expect(
      postUrls.some((u) => u.endsWith("/message-attachment-uploads")),
    ).toBe(false);
    expect(postUrls.some((u) => u.endsWith("/messages"))).toBe(false);

    postUrls.length = 0;
    const followRejectRes = await service.sendFollowUpTurn({
      sideChatId: "sc_r5",
      actorId: "actor_a",
      prompt: "Follow-up with pre-upload resolveAgents reject",
      attachment: sampleAttachment,
      beforeStep: (step) => {
        if (step === "upload_attachment") {
          rejectResolveAgentsOnce = true;
        }
        return { allow: true };
      },
    });
    expect(followRejectRes).toMatchObject({
      ok: false,
      code: "AIRGAP_CLOUD_BLOCKED",
    });
    expect(
      postUrls.some((u) => u.endsWith("/message-attachment-uploads")),
    ).toBe(false);
    expect(postUrls.some((u) => u.endsWith("/messages"))).toBe(false);

    // 2. Pre-upload resolveConfig single throw (NOT_CONNECTED) MUST hard-abort BOTH startSideChatTurn & sendFollowUpTurn!
    postUrls.length = 0;
    const startConfigThrowRes = await service.startSideChatTurn({
      actorId: "actor_a",
      prompt: "Start with config throw before upload",
      envelope: SAMPLE_ENVELOPE,
      attachment: sampleAttachment,
      beforeStep: (step) => {
        if (step === "upload_attachment") {
          throwConfigNext = true;
        }
        return { allow: true };
      },
    });
    expect(startConfigThrowRes).toMatchObject({
      ok: false,
      code: "NOT_CONNECTED",
    });
    expect(
      postUrls.some((u) => u.endsWith("/message-attachment-uploads")),
    ).toBe(false);
    expect(postUrls.some((u) => u.endsWith("/messages"))).toBe(false);

    postUrls.length = 0;
    const followConfigThrowRes = await service.sendFollowUpTurn({
      sideChatId: "sc_r5",
      actorId: "actor_a",
      prompt: "Follow-up with config throw before upload",
      attachment: sampleAttachment,
      beforeStep: (step) => {
        if (step === "upload_attachment") {
          throwConfigNext = true;
        }
        return { allow: true };
      },
    });
    expect(followConfigThrowRes).toMatchObject({
      ok: false,
      code: "NOT_CONNECTED",
    });
    expect(
      postUrls.some((u) => u.endsWith("/message-attachment-uploads")),
    ).toBe(false);
    expect(postUrls.some((u) => u.endsWith("/messages"))).toBe(false);

    // 3. Contrast: after all prechecks pass, a pure HTTP 500 attachment upload error still degrades softly to /messages
    airgap = false;
    uploadHttpStatus = 500;
    postUrls.length = 0;
    const softDegradeRes = await service.startSideChatTurn({
      actorId: "actor_a",
      prompt: "Pure upload 500 degrades softly",
      envelope: SAMPLE_ENVELOPE,
      attachment: sampleAttachment,
    });
    expect(softDegradeRes).toMatchObject({ ok: true, sideChatId: "sc_r5" });
    expect(
      postUrls.some((u) => u.endsWith("/message-attachment-uploads")),
    ).toBe(true);
    expect(postUrls.some((u) => u.endsWith("/messages"))).toBe(true);
  });

  it("Round 6 closure: fetchSnapshot sets activeRunKnown=false on /run-statuses 503, and uploadAttachment uses whitelist soft-degrade (hard-aborts AirgapBlockedError, coded AIRGAP_BLOCKED, 403, and isAirgapEnabled throws)", async () => {
    let airgap = true;
    let throwAirgapCallbackOnce = false;
    let runStatusesHttp = 503;
    let uploadMode:
      | "ok"
      | "airgap_error"
      | "coded_airgap"
      | "http_403"
      | "network_type_error" = "ok";
    const postUrls: string[] = [];

    const fetcher = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if ((init?.method ?? "GET") === "POST") postUrls.push(url);
        if (url.endsWith("/another-me")) {
          return jsonResponse({
            agent_actor_id: "actor_a",
            room_id: "room_am",
          });
        }
        if (url.endsWith("/agents")) {
          return jsonResponse({
            items: [
              {
                actor: { id: "actor_a", display_name: "Agent A" },
                runtime: {
                  model: "qwen3-8b",
                  placement: { runtime_type: "pi", computer_id: "comp_1" },
                },
              },
            ],
          });
        }
        if (url.endsWith("/local-computers")) {
          return jsonResponse({
            items: [{ computer_id: "comp_1", status: "online", runtimes: [] }],
          });
        }
        if (url.endsWith("/local-computers/comp_1/local-models")) {
          return jsonResponse({
            available: true,
            models: [
              {
                model: { id: "qwen3-8b", name: "Qwen3 8B", vision: true },
                used_by: [{ agent_id: "actor_a", name: "Agent A" }],
              },
            ],
          });
        }
        if (url.endsWith("/side-chats")) {
          return jsonResponse({ id: "sc_r6" }, 201);
        }
        if (url.endsWith("/message-attachment-uploads")) {
          if (uploadMode === "airgap_error") {
            throw new AirgapBlockedError();
          }
          if (uploadMode === "coded_airgap") {
            throw Object.assign(new Error("blocked"), {
              code: "AIRGAP_BLOCKED",
            });
          }
          if (uploadMode === "http_403") {
            return jsonResponse({ error: "forbidden" }, 403);
          }
          if (uploadMode === "network_type_error") {
            throw new TypeError("fetch failed");
          }
          return jsonResponse({ id: "upl_r6" }, 201);
        }
        if (url.endsWith("/messages")) {
          if ((init?.method ?? "GET") === "GET") {
            return jsonResponse({
              items: [
                {
                  id: "m_1",
                  message_kind: "conversation",
                  sender_actor_type: "human",
                  raw_message: "Hi",
                  created_at: "2026-12-21T00:00:00Z",
                },
              ],
            });
          }
          return jsonResponse({ id: "msg_r6" }, 201);
        }
        if (url.endsWith("/run-statuses")) {
          if (runStatusesHttp !== 200) {
            return jsonResponse({ error: "unavailable" }, runStatusesHttp);
          }
          return jsonResponse({ items: [] }, 200);
        }
        return jsonResponse({}, 404);
      },
    ) as unknown as typeof fetch;

    const service = new PointChatService({
      resolveConfig: () => ({
        serverUrl: "http://127.0.0.1:4100",
        tenantId: "t_r6",
      }),
      sessionCookie: async () => "teamhub_session=tok",
      isAirgapEnabled: () => {
        if (throwAirgapCallbackOnce) {
          throwAirgapCallbackOnce = false;
          throw new Error("airgap probe threw once");
        }
        return airgap;
      },
      fetcher,
    });

    // 1. P1-6: fetchSnapshot reports activeRunKnown=false when /run-statuses returns 503, true when 200
    runStatusesHttp = 503;
    const snap503 = await service.fetchSnapshot("sc_r6", new Map(), new Map());
    expect(snap503?.activeRunKnown).toBe(false);
    expect(snap503?.activeRun).toBeNull();
    expect(snap503?.messages).toHaveLength(1);

    runStatusesHttp = 200;
    const snap200 = await service.fetchSnapshot("sc_r6", new Map(), new Map());
    expect(snap200?.activeRunKnown).toBe(true);

    const sampleAttachment = {
      bytes: new Uint8Array([1, 2, 3, 4, 5, 6]),
      filename: "cap.png",
      mediaType: "image/png" as const,
    };

    // 2. P1-7: Single throw in final pre-upload Air-Gap check MUST hard-abort (0 upload POSTs, 0 /messages POSTs)
    postUrls.length = 0;
    const preAirgapThrowRes = await service.startSideChatTurn({
      actorId: "actor_a",
      prompt: "Pre-upload airgap throw",
      envelope: SAMPLE_ENVELOPE,
      attachment: sampleAttachment,
      beforeStep: (step) => {
        if (step === "upload_attachment") {
          throwAirgapCallbackOnce = true;
        }
        return { allow: true };
      },
    });
    expect(preAirgapThrowRes.ok).toBe(false);
    expect(
      postUrls.some((u) => u.endsWith("/message-attachment-uploads")),
    ).toBe(false);
    expect(postUrls.some((u) => u.endsWith("/messages"))).toBe(false);

    // 3. P1-7: fetch throwing AirgapBlockedError during upload MUST hard-abort start & follow-up (0 /messages POSTs)
    uploadMode = "airgap_error";
    postUrls.length = 0;
    const airgapErrStart = await service.startSideChatTurn({
      actorId: "actor_a",
      prompt: "Upload AirgapBlockedError",
      envelope: SAMPLE_ENVELOPE,
      attachment: sampleAttachment,
    });
    expect(airgapErrStart).toMatchObject({
      ok: false,
      code: "AIRGAP_CLOUD_BLOCKED",
    });
    expect(postUrls.some((u) => u.endsWith("/messages"))).toBe(false);

    postUrls.length = 0;
    const airgapErrFollow = await service.sendFollowUpTurn({
      sideChatId: "sc_r6",
      actorId: "actor_a",
      prompt: "Follow-up AirgapBlockedError",
      attachment: sampleAttachment,
    });
    expect(airgapErrFollow).toMatchObject({
      ok: false,
      code: "AIRGAP_CLOUD_BLOCKED",
    });
    expect(postUrls.some((u) => u.endsWith("/messages"))).toBe(false);

    // 4. P1-7: fetch throwing coded AIRGAP_BLOCKED or HTTP 403 MUST hard-abort (0 /messages POSTs)
    uploadMode = "coded_airgap";
    postUrls.length = 0;
    const codedErrRes = await service.startSideChatTurn({
      actorId: "actor_a",
      prompt: "Upload coded AIRGAP_BLOCKED",
      envelope: SAMPLE_ENVELOPE,
      attachment: sampleAttachment,
    });
    expect(codedErrRes.ok).toBe(false);
    expect(postUrls.some((u) => u.endsWith("/messages"))).toBe(false);

    uploadMode = "http_403";
    postUrls.length = 0;
    const http403Res = await service.startSideChatTurn({
      actorId: "actor_a",
      prompt: "Upload HTTP 403",
      envelope: SAMPLE_ENVELOPE,
      attachment: sampleAttachment,
    });
    expect(http403Res).toMatchObject({
      ok: false,
      code: "ATTACHMENT_UPLOAD_FORBIDDEN",
    });
    expect(postUrls.some((u) => u.endsWith("/messages"))).toBe(false);

    // 5. Contrast: whitelisted standard fetch network TypeError after all prechecks pass degrades softly to /messages
    airgap = false;
    uploadMode = "network_type_error";
    postUrls.length = 0;
    const networkSoftRes = await service.startSideChatTurn({
      actorId: "actor_a",
      prompt: "Upload network TypeError degrades softly",
      envelope: SAMPLE_ENVELOPE,
      attachment: sampleAttachment,
    });
    expect(networkSoftRes).toMatchObject({ ok: true, sideChatId: "sc_r6" });
    expect(postUrls.some((u) => u.endsWith("/messages"))).toBe(true);
  });

  it("Round 7 closure: upload walks cause chain, inspects non-2xx error envelope, hard-aborts unreadable/id-less 201, and agentsCacheVersion prevents cross-server cache poisoning/fallback", async () => {
    let clock = 700_000;
    let serverUrl = "http://127.0.0.1:4101";
    let failServerB = false;
    let uploadScenario:
      | "http_503_airgap_body"
      | "http_201_stream_airgap"
      | "http_201_missing_id"
      | "type_error_airgap_cause"
      | "plain_http_500" = "http_503_airgap_body";
    const postUrls: string[] = [];
    const serverAGate: { resolve?: () => void } = {};
    let holdServerAOnce = false;

    const fetcher = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if ((init?.method ?? "GET") === "POST") postUrls.push(url);

        if (url.startsWith("http://127.0.0.1:4101") && holdServerAOnce) {
          if (url.endsWith("/agents")) {
            holdServerAOnce = false;
            await new Promise<void>((resolve) => {
              serverAGate.resolve = resolve;
            });
          }
        }
        if (url.startsWith("http://127.0.0.1:4102") && failServerB) {
          throw new TypeError("server B offline");
        }

        if (url.endsWith("/another-me")) {
          const isB = url.startsWith("http://127.0.0.1:4102");
          return jsonResponse({
            agent_actor_id: isB ? "actor_b" : "actor_a",
            room_id: isB ? "room_b" : "room_a",
          });
        }
        if (url.endsWith("/agents")) {
          const isB = url.startsWith("http://127.0.0.1:4102");
          return jsonResponse({
            items: [
              {
                actor: {
                  id: isB ? "actor_b" : "actor_a",
                  display_name: isB ? "Server B Agent" : "Server A Agent",
                },
                runtime: {
                  model: "qwen3-8b",
                  placement: { runtime_type: "pi", computer_id: "comp_1" },
                },
              },
            ],
          });
        }
        if (url.endsWith("/local-computers")) {
          return jsonResponse({
            items: [{ computer_id: "comp_1", status: "online", runtimes: [] }],
          });
        }
        if (url.endsWith("/local-computers/comp_1/local-models")) {
          return jsonResponse({
            available: true,
            models: [
              {
                model: { id: "qwen3-8b", name: "Qwen3 8B", vision: true },
                used_by: [
                  { agent_id: "actor_a", name: "Server A Agent" },
                  { agent_id: "actor_b", name: "Server B Agent" },
                ],
              },
            ],
          });
        }
        if (url.endsWith("/side-chats")) {
          return jsonResponse({ id: "sc_r7" }, 201);
        }
        if (url.endsWith("/message-attachment-uploads")) {
          if (uploadScenario === "http_503_airgap_body") {
            return jsonResponse(
              {
                error: {
                  code: "AIRGAP_BLOCKED",
                  message: "Blocked by Air-Gap proxy",
                },
              },
              503,
            );
          }
          if (uploadScenario === "http_201_stream_airgap") {
            return {
              ok: true,
              status: 201,
              json: async () => {
                throw new AirgapBlockedError();
              },
              text: async () => {
                throw new AirgapBlockedError();
              },
            } as unknown as Response;
          }
          if (uploadScenario === "http_201_missing_id") {
            return jsonResponse({ status: "accepted" }, 201);
          }
          if (uploadScenario === "type_error_airgap_cause") {
            throw new TypeError("fetch failed", {
              cause: new AirgapBlockedError(),
            });
          }
          return jsonResponse({ error: "transient upload error" }, 500);
        }
        if (url.endsWith("/messages")) {
          return jsonResponse({ id: "msg_r7" }, 201);
        }
        return jsonResponse({}, 404);
      },
    ) as unknown as typeof fetch;

    const service = new PointChatService({
      resolveConfig: () => ({ serverUrl, tenantId: "t_r7" }),
      sessionCookie: async () => "teamhub_session=tok",
      isAirgapEnabled: () => false,
      fetcher,
      now: () => clock,
    });

    const sampleAttachment = {
      bytes: new Uint8Array([1, 2, 3, 4, 5, 6]),
      filename: "cap.png",
      mediaType: "image/png" as const,
    };

    // 1. P1-7: HTTP 503 with {"error":{"code":"AIRGAP_BLOCKED"}} MUST hard-abort (0 /messages POSTs)
    uploadScenario = "http_503_airgap_body";
    postUrls.length = 0;
    const res503Airgap = await service.startSideChatTurn({
      actorId: "actor_a",
      prompt: "503 AIRGAP_BLOCKED body",
      envelope: SAMPLE_ENVELOPE,
      attachment: sampleAttachment,
    });
    expect(res503Airgap).toMatchObject({
      ok: false,
      code: "AIRGAP_CLOUD_BLOCKED",
    });
    expect(postUrls.some((u) => u.endsWith("/messages"))).toBe(false);

    // 2. P1-7: HTTP 201 whose JSON body read throws AirgapBlockedError MUST hard-abort (0 /messages POSTs)
    uploadScenario = "http_201_stream_airgap";
    postUrls.length = 0;
    const res201Stream = await service.startSideChatTurn({
      actorId: "actor_a",
      prompt: "201 body read throws AirgapBlockedError",
      envelope: SAMPLE_ENVELOPE,
      attachment: sampleAttachment,
    });
    expect(res201Stream).toMatchObject({
      ok: false,
      code: "AIRGAP_CLOUD_BLOCKED",
    });
    expect(postUrls.some((u) => u.endsWith("/messages"))).toBe(false);

    // 3. P1-7: HTTP 201 missing upload id MUST hard-abort (0 /messages POSTs) on both start & follow-up
    uploadScenario = "http_201_missing_id";
    postUrls.length = 0;
    const res201NoId = await service.startSideChatTurn({
      actorId: "actor_a",
      prompt: "201 missing id",
      envelope: SAMPLE_ENVELOPE,
      attachment: sampleAttachment,
    });
    expect(res201NoId).toMatchObject({
      ok: false,
      code: "ATTACHMENT_UPLOAD_INVALID",
    });
    expect(postUrls.some((u) => u.endsWith("/messages"))).toBe(false);

    postUrls.length = 0;
    const follow201NoId = await service.sendFollowUpTurn({
      sideChatId: "sc_r7",
      actorId: "actor_a",
      prompt: "Follow-up 201 missing id",
      attachment: sampleAttachment,
    });
    expect(follow201NoId).toMatchObject({
      ok: false,
      code: "ATTACHMENT_UPLOAD_INVALID",
    });
    expect(postUrls.some((u) => u.endsWith("/messages"))).toBe(false);

    // 4. P1-7: TypeError with nested AirgapBlockedError cause MUST hard-abort (0 /messages POSTs)
    uploadScenario = "type_error_airgap_cause";
    postUrls.length = 0;
    const resCauseAirgap = await service.startSideChatTurn({
      actorId: "actor_a",
      prompt: "TypeError cause AirgapBlockedError",
      envelope: SAMPLE_ENVELOPE,
      attachment: sampleAttachment,
    });
    expect(resCauseAirgap).toMatchObject({
      ok: false,
      code: "AIRGAP_CLOUD_BLOCKED",
    });
    expect(postUrls.some((u) => u.endsWith("/messages"))).toBe(false);

    // 5. Contrast: Plain HTTP 500 with non-security error body still degrades softly to /messages
    uploadScenario = "plain_http_500";
    postUrls.length = 0;
    const resPlain500 = await service.startSideChatTurn({
      actorId: "actor_a",
      prompt: "Plain 500 soft degrade",
      envelope: SAMPLE_ENVELOPE,
      attachment: sampleAttachment,
    });
    expect(resPlain500).toMatchObject({ ok: true, sideChatId: "sc_r7" });
    expect(postUrls.some((u) => u.endsWith("/messages"))).toBe(true);

    // 6. New P2: Switch Server A -> Server B while A is in-flight; B finishes first, A finishes late ->
    // MUST NOT poison cache, and later Server B network outage MUST NOT fall back to Server A's agents!
    service.invalidateCache();
    serverUrl = "http://127.0.0.1:4101";
    holdServerAOnce = true;
    const reqA = service.resolveAgents({ forceRefresh: true });
    await Promise.resolve();
    await Promise.resolve();

    // Switch to Server B and invalidate cache
    serverUrl = "http://127.0.0.1:4102";
    service.invalidateCache();
    const resB = await service.resolveAgents({ forceRefresh: true });
    expect(resB.agents[0]?.actorId).toBe("actor_b");

    // Now late Server A resolves AFTER Server B -> MUST NOT overwrite cache!
    serverAGate.resolve?.();
    await reqA;

    // Advance past Server B cache TTL and simulate Server B network outage on card reopen
    clock += 20_000;
    failServerB = true;
    const resBOutage = await service.resolveAgents();
    expect(resBOutage.error?.code).toBe("AGENTS_LOAD_FAILED");
    expect(resBOutage.agents).toEqual([]);
  });

  it("Round 8 closure: 9-level TypeError cause wrapping AirgapBlockedError and detached ArrayBuffer local prepare TypeError both hard-abort start & follow-up with 0 /messages", async () => {
    let throwDeepCause = false;
    const postUrls: string[] = [];

    const fetcher = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if ((init?.method ?? "GET") === "POST") postUrls.push(url);
        if (url.endsWith("/another-me")) {
          return jsonResponse({
            agent_actor_id: "actor_a",
            room_id: "room_a",
          });
        }
        if (url.endsWith("/agents")) {
          return jsonResponse({
            items: [
              {
                actor: { id: "actor_a", display_name: "Agent A" },
                runtime: {
                  model: "qwen3-8b",
                  placement: { runtime_type: "pi", computer_id: "comp_1" },
                },
              },
            ],
          });
        }
        if (url.endsWith("/local-computers")) {
          return jsonResponse({
            items: [{ computer_id: "comp_1", status: "online", runtimes: [] }],
          });
        }
        if (url.endsWith("/local-computers/comp_1/local-models")) {
          return jsonResponse({
            available: true,
            models: [
              {
                model: { id: "qwen3-8b", name: "Qwen3 8B", vision: true },
                used_by: [{ agent_id: "actor_a", name: "Agent A" }],
              },
            ],
          });
        }
        if (url.endsWith("/side-chats")) {
          return jsonResponse({ id: "sc_r8" }, 201);
        }
        if (url.endsWith("/message-attachment-uploads")) {
          if (throwDeepCause) {
            let err: unknown = new AirgapBlockedError();
            for (let i = 0; i < 9; i += 1) {
              err = new TypeError(`fetch wrapper ${i}`, { cause: err });
            }
            throw err;
          }
          return jsonResponse({ id: "upl_r8" }, 201);
        }
        if (url.endsWith("/messages")) {
          return jsonResponse({ id: "msg_r8" }, 201);
        }
        return jsonResponse({}, 404);
      },
    ) as unknown as typeof fetch;

    const service = new PointChatService({
      resolveConfig: () => ({
        serverUrl: "http://127.0.0.1:4100",
        tenantId: "t_r8",
      }),
      sessionCookie: async () => "teamhub_session=tok",
      isAirgapEnabled: () => false,
      fetcher,
    });

    const validAttachment = {
      bytes: new Uint8Array([1, 2, 3, 4, 5, 6]),
      filename: "cap.png",
      mediaType: "image/png" as const,
    };

    // 1. 9-level TypeError wrapping AirgapBlockedError exceeds depth cap -> Fail-Closed abortTurn=true (0 /messages!)
    throwDeepCause = true;
    postUrls.length = 0;
    const deepStart = await service.startSideChatTurn({
      actorId: "actor_a",
      prompt: "9-deep cause start",
      envelope: SAMPLE_ENVELOPE,
      attachment: validAttachment,
    });
    expect(deepStart.ok).toBe(false);
    expect(postUrls.some((u) => u.endsWith("/messages"))).toBe(false);

    postUrls.length = 0;
    const deepFollow = await service.sendFollowUpTurn({
      sideChatId: "sc_r8",
      actorId: "actor_a",
      prompt: "9-deep cause follow-up",
      attachment: validAttachment,
    });
    expect(deepFollow.ok).toBe(false);
    expect(postUrls.some((u) => u.endsWith("/messages"))).toBe(false);
    throwDeepCause = false;

    // 2. Detached ArrayBuffer throws TypeError during local Uint8Array copy -> hard-aborts start & follow-up (0 upload & 0 /messages!)
    const rawBuf = new ArrayBuffer(8);
    const detachedView = new Uint8Array(rawBuf);
    structuredClone(rawBuf, { transfer: [rawBuf] });
    const detachedAttachment = {
      bytes: detachedView,
      filename: "detached.png",
      mediaType: "image/png" as const,
    };

    postUrls.length = 0;
    const detachedStart = await service.startSideChatTurn({
      actorId: "actor_a",
      prompt: "Detached buffer start",
      envelope: SAMPLE_ENVELOPE,
      attachment: detachedAttachment,
    });
    expect(detachedStart).toMatchObject({
      ok: false,
      code: "ATTACHMENT_PREPARE_FAILED",
    });
    expect(
      postUrls.some((u) => u.endsWith("/message-attachment-uploads")),
    ).toBe(false);
    expect(postUrls.some((u) => u.endsWith("/messages"))).toBe(false);

    postUrls.length = 0;
    const detachedFollow = await service.sendFollowUpTurn({
      sideChatId: "sc_r8",
      actorId: "actor_a",
      prompt: "Detached buffer follow-up",
      attachment: detachedAttachment,
    });
    expect(detachedFollow).toMatchObject({
      ok: false,
      code: "ATTACHMENT_PREPARE_FAILED",
    });
    expect(
      postUrls.some((u) => u.endsWith("/message-attachment-uploads")),
    ).toBe(false);
    expect(postUrls.some((u) => u.endsWith("/messages"))).toBe(false);
  });
});
