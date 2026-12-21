import { describe, expect, it, vi } from "vitest";

import {
  clearNodeAirgapLedger,
  getNodeAirgapSnapshot,
  resetNodeAirgapForTest,
  setNodeAirgapEnabled,
} from "../src/airgap-runtime.js";
import { MatrixAdapter } from "../src/channels/providers/matrix/adapter.js";
import { MattermostAdapter } from "../src/channels/providers/mattermost/adapter.js";
import { MattermostWebSocketClient } from "../src/channels/providers/mattermost/ws-client.js";
import { splitCommonMarkMarkdown } from "../src/channels/providers/markdown.js";

import {
  assertSafeSelfHostedUrl,
  assertSafeSelfHostedWsUrl,
  assertSafeSelfHostedTarget,
} from "../src/channels/providers/selfhosted-url.js";
import {
  safeMatrixFormattedBody,
  splitMatrixMarkdown,
} from "../src/channels/providers/matrix/protocol.js";
import {
  extractMattermostPairingCode,
  splitMattermostMarkdown,
} from "../src/channels/providers/mattermost/protocol.js";
import { matrixRequest } from "../src/channels/providers/matrix/rest.js";
import { mattermostRequest } from "../src/channels/providers/mattermost/rest.js";

describe("Wave 2C self-hosted URL guard", () => {
  const publicLookup = async () => [{ address: "8.8.8.8", family: 4 as const }];
  it("rejects metadata and credentials in URLs", () => {
    expect(() =>
      assertSafeSelfHostedUrl("http://169.254.169.254", true),
    ).toThrow();
    expect(() =>
      assertSafeSelfHostedUrl("https://user:pass@example.com"),
    ).toThrow();
    expect(() => assertSafeSelfHostedUrl("http://127.0.0.1")).toThrow();
    expect(assertSafeSelfHostedWsUrl("https://chat.example.com")).toBe(
      "wss://chat.example.com/",
    );
  });
  it("keeps fenced markdown balanced and escapes Matrix HTML", () => {
    const parts = splitMatrixMarkdown(
      "```\n<unsafe>\n```\n" + "x".repeat(100),
      40,
    );
    expect(
      parts.every((part) => (part.match(/```/gu)?.length ?? 0) % 2 === 0),
    ).toBe(true);
    expect(safeMatrixFormattedBody("<script>alert(1)</script>")).toContain(
      "&lt;script&gt;",
    );
  });
  it("recognizes Mattermost pairing codes", () => {
    expect(extractMattermostPairingCode("Please send ABC234")).toBe("ABC234");
    expect(
      splitMattermostMarkdown("a".repeat(40), 10).every(
        (part) => part.length <= 10,
      ),
    ).toBe(true);
  });
  it("rejects every resolved private or metadata address, including mapped IPv6", async () => {
    const lookup = async () => [
      { address: "::ffff:169.254.169.254", family: 6 as const },
    ];
    await expect(
      assertSafeSelfHostedTarget("https://chat.example.com", true, lookup),
    ).rejects.toMatchObject({ errorCode: "SSRF_BLOCKED" });
    await expect(
      assertSafeSelfHostedTarget(
        "https://chat.example.com",
        false,
        async () => [
          { address: "10.0.0.8", family: 4 as const },
          { address: "203.0.113.20", family: 4 as const },
        ],
      ),
    ).rejects.toMatchObject({ errorCode: "SSRF_BLOCKED" });
  });
  it("runs DNS preflight before physical REST calls and stops permanent auth errors", async () => {
    let matrixCalls = 0;
    let mattermostCalls = 0;
    const privateLookup = async () => [
      { address: "10.0.0.8", family: 4 as const },
    ];
    await expect(
      matrixRequest({
        homeserverUrl: "https://matrix.example.test",
        accessToken: "matrix-token",
        path: "/_matrix/client/v3/account/whoami",
        activityKind: "auth",
        fetchImpl: async () => {
          matrixCalls += 1;
          return new Response("{}", { status: 200 });
        },
        lookupImpl: privateLookup,
      }),
    ).rejects.toMatchObject({ errorCode: "SSRF_BLOCKED" });
    await expect(
      mattermostRequest({
        serverUrl: "https://mattermost.example.test",
        accessToken: "mattermost-token",
        path: "/api/v4/users/me",
        activityKind: "auth",
        fetchImpl: async () => {
          mattermostCalls += 1;
          return new Response("{}", { status: 200 });
        },
        lookupImpl: privateLookup,
      }),
    ).rejects.toMatchObject({ errorCode: "SSRF_BLOCKED" });
    expect(matrixCalls).toBe(0);
    expect(mattermostCalls).toBe(0);

    await expect(
      matrixRequest({
        homeserverUrl: "https://matrix.example.test",
        accessToken: "matrix-token",
        path: "/_matrix/client/v3/send",
        method: "PUT",
        body: { body: "hello" },
        activityKind: "text",
        nonIdempotentDelivery: true,
        fetchImpl: async () => new Response("{}", { status: 401 }),
        lookupImpl: publicLookup,
      }),
    ).rejects.toMatchObject({ errorCode: "MATRIX_AUTH_EXPIRED" });
    await expect(
      mattermostRequest({
        serverUrl: "https://mattermost.example.test",
        accessToken: "mattermost-token",
        path: "/api/v4/posts",
        method: "POST",
        body: { message: "hello" },
        activityKind: "text",
        nonIdempotentDelivery: true,
        fetchImpl: async () => new Response("{}", { status: 403 }),
        lookupImpl: publicLookup,
      }),
    ).rejects.toMatchObject({ errorCode: "MATTERMOST_FORBIDDEN" });
  });
  it("keeps long no-newline fenced blocks bounded without orphan fences", () => {
    for (const split of [splitMatrixMarkdown, splitMattermostMarkdown]) {
      const parts = split("```\n" + "x".repeat(200) + "\n```", 24);
      expect(parts.length).toBeGreaterThan(1);
      expect(parts.every((part) => part.length <= 24)).toBe(true);
      expect(
        parts.every((part) => (part.match(/```/gu)?.length ?? 0) % 2 === 0),
      ).toBe(true);
    }
  });
  it("preserves balanced fences after plain text prefixes", () => {
    const parts = splitMatrixMarkdown(
      "intro " +
        "y".repeat(45) +
        "\n```ts\n" +
        "z".repeat(100) +
        "\n```\noutro",
      24,
    );
    expect(parts.every((part) => part.length <= 24)).toBe(true);
    expect(
      parts.every((part) => (part.match(/```/gu)?.length ?? 0) % 2 === 0),
    ).toBe(true);
  });
  it("propagates a 429 disarm conflict for both non-idempotent transports", async () => {
    const fetchImpl = async () =>
      new Response(JSON.stringify({ error: "slow down" }), { status: 429 });
    const hook = async () => "conflict" as const;
    await expect(
      matrixRequest({
        homeserverUrl: "https://matrix.example.test",
        accessToken: "matrix-token",
        path: "/_matrix/client/v3/rooms/r/send/m.room.message/t",
        method: "PUT",
        body: { body: "hello" },
        activityKind: "text",
        nonIdempotentDelivery: true,
        fetchImpl,
        disarmPhysicalSend: hook,
        lookupImpl: publicLookup,
      }),
    ).rejects.toMatchObject({ intentCasConflict: true });
    await expect(
      mattermostRequest({
        serverUrl: "https://mattermost.example.test",
        accessToken: "mattermost-token",
        path: "/api/v4/posts",
        method: "POST",
        body: { message: "hello" },
        activityKind: "text",
        nonIdempotentDelivery: true,
        fetchImpl,
        disarmPhysicalSend: hook,
        lookupImpl: publicLookup,
      }),
    ).rejects.toMatchObject({ intentCasConflict: true });
  });

  it("validates DNS for production fetch paths when fetch is not injected", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const privateLookup = async () => [
        { address: "127.0.0.1", family: 4 as const },
      ];
      await expect(
        matrixRequest({
          homeserverUrl: "https://matrix.example.test",
          accessToken: "token",
          path: "/_matrix/client/v3/account/whoami",
          activityKind: "auth",
          lookupImpl: privateLookup,
        }),
      ).rejects.toMatchObject({ errorCode: "SSRF_BLOCKED" });
      await expect(
        mattermostRequest({
          serverUrl: "https://mattermost.example.test",
          accessToken: "token",
          path: "/api/v4/users/me",
          activityKind: "auth",
          lookupImpl: async () => [
            { address: "169.254.169.254", family: 4 as const },
          ],
        }),
      ).rejects.toMatchObject({ errorCode: "SSRF_BLOCKED" });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("uses the production adapter path with DNS rebinding protection", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const matrixController = new AbortController();
    const matrixStatuses: Array<{ errorCode?: string | null }> = [];
    try {
      const matrix = new MatrixAdapter({
        bindingId: "matrix-production",
        homeserverUrl: "https://matrix.example.test",
        accessToken: "token",
        logger: { log: vi.fn() } as never,
        lookupImpl: async () => [{ address: "127.0.0.1", family: 4 as const }],
      });
      await matrix.start({
        signal: matrixController.signal,
        onInbound: async () => true,
        onStatus: async (status) => {
          matrixStatuses.push(status);
          matrixController.abort();
        },
      });
      expect(matrixStatuses.at(-1)?.errorCode).toBe("SSRF_BLOCKED");
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      matrixController.abort();
      vi.unstubAllGlobals();
    }
  });

  it("keeps 429 response-body overflow confirmed-not-sent and disarms first", async () => {
    const huge429 = () =>
      new Response("rate limited", {
        status: 429,
        headers: { "content-length": String(8 * 1024 * 1024) },
      });
    const matrixDisarm = vi.fn(async () => "disarmed" as const);
    const mattermostDisarm = vi.fn(async () => "disarmed" as const);
    await expect(
      matrixRequest({
        homeserverUrl: "https://matrix.example.test",
        accessToken: "token",
        path: "/_matrix/client/v3/send",
        method: "PUT",
        body: { body: "x" },
        activityKind: "text",
        nonIdempotentDelivery: true,
        fetchImpl: async () => huge429(),
        lookupImpl: publicLookup,
        disarmPhysicalSend: matrixDisarm,
      }),
    ).rejects.toMatchObject({
      confirmedNotSent: true,
      ambiguousDelivery: false,
    });
    await expect(
      mattermostRequest({
        serverUrl: "https://mattermost.example.test",
        accessToken: "token",
        path: "/api/v4/posts",
        method: "POST",
        body: { message: "x" },
        activityKind: "text",
        nonIdempotentDelivery: true,
        fetchImpl: async () => huge429(),
        lookupImpl: publicLookup,
        disarmPhysicalSend: mattermostDisarm,
      }),
    ).rejects.toMatchObject({
      confirmedNotSent: true,
      ambiguousDelivery: false,
    });
    expect(matrixDisarm).toHaveBeenCalledOnce();
    expect(mattermostDisarm).toHaveBeenCalledOnce();
  });

  it("maps Matrix DNS-time caller abort to confirmed-not-sent", async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 }));
    const request = matrixRequest({
      homeserverUrl: "https://matrix.example.test",
      accessToken: "token",
      path: "/_matrix/client/v3/rooms/r/send/m.room.message/t",
      method: "PUT",
      body: { body: "hello" },
      activityKind: "text",
      nonIdempotentDelivery: true,
      fetchImpl,
      abortSignal: controller.signal,
      lookupImpl: async () => new Promise<never>(() => undefined),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    await expect(request).rejects.toMatchObject({
      confirmedNotSent: true,
      ambiguousDelivery: false,
      retryable: false,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("maps Mattermost DNS-time caller abort to confirmed-not-sent", async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 }));
    const request = mattermostRequest({
      serverUrl: "https://mattermost.example.test",
      accessToken: "token",
      path: "/api/v4/posts",
      method: "POST",
      body: { message: "hello" },
      activityKind: "text",
      nonIdempotentDelivery: true,
      fetchImpl,
      abortSignal: controller.signal,
      lookupImpl: async () => new Promise<never>(() => undefined),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    await expect(request).rejects.toMatchObject({
      confirmedNotSent: true,
      ambiguousDelivery: false,
      retryable: false,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("maps intent CAS conflicts through both adapters", async () => {
    const fetch429 = async () => new Response("slow down", { status: 429 });
    const matrix = new MatrixAdapter({
      bindingId: "matrix-binding",
      homeserverUrl: "https://matrix.example.test",
      accessToken: "token",
      remoteUserId: "@owner:example.test",
      initialState: { room_id: "!room:example.test" },
      logger: { log: vi.fn() } as never,
      fetchImpl: fetch429,
      lookupImpl: publicLookup,
    });
    const mattermost = new MattermostAdapter({
      bindingId: "mattermost-binding",
      serverUrl: "https://mattermost.example.test",
      accessToken: "token",
      remoteUserId: "owner",
      initialState: { channel_id: "dm" },
      logger: { log: vi.fn() } as never,
      fetchImpl: fetch429,
      lookupImpl: publicLookup,
    });
    const matrixOutcome = await matrix.sendText({
      text: "hello",
      roomSeq: 1,
      disarmPhysicalSend: async () => "conflict",
    });
    const mattermostOutcome = await mattermost.sendText({
      text: "hello",
      roomSeq: 1,
      disarmPhysicalSend: async () => "conflict",
    });
    expect(matrixOutcome).toMatchObject({
      ok: false,
      intentCasConflict: true,
      errorCode: "CHANNEL_INTENT_CAS_CONFLICT",
    });
    expect(mattermostOutcome).toMatchObject({
      ok: false,
      intentCasConflict: true,
      errorCode: "CHANNEL_INTENT_CAS_CONFLICT",
    });
  });

  it("uses a zero-timeline first Matrix sync and still processes returned events", async () => {
    const controller = new AbortController();
    const urls: string[] = [];
    let syncCount = 0;
    let inboundCount = 0;
    const fetchImpl = async (input: RequestInfo | URL) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      urls.push(url);
      if (url.includes("/account/whoami"))
        return new Response(JSON.stringify({ user_id: "@bot:example.test" }));
      if (url.includes("/_matrix/client/v3/sync")) {
        syncCount += 1;
        if (syncCount > 1) controller.abort();
        return new Response(
          JSON.stringify({
            next_batch: `batch-${String(syncCount)}`,
            account_data: {
              events: [
                {
                  type: "m.direct",
                  content: { "@owner:example.test": ["!room:example.test"] },
                },
              ],
            },
            rooms: {
              join: {
                "!room:example.test": {
                  timeline: {
                    events: [
                      {
                        type: "m.room.message",
                        event_id: "$event-1",
                        sender: "@owner:example.test",
                        origin_server_ts: 1,
                        content: { msgtype: "m.text", body: "hello" },
                      },
                    ],
                  },
                },
              },
            },
          }),
        );
      }
      throw new Error(`unexpected URL ${url}`);
    };
    const adapter = new MatrixAdapter({
      bindingId: "matrix-binding",
      homeserverUrl: "https://matrix.example.test",
      accessToken: "token",
      remoteUserId: "@owner:example.test",
      initialState: { room_id: "!room:example.test" },
      logger: { log: vi.fn() } as never,
      fetchImpl,
      lookupImpl: publicLookup,
    });
    try {
      await adapter.start({
        signal: controller.signal,
        onInbound: async () => {
          inboundCount += 1;
          return true;
        },
        onStatus: async () => undefined,
      });
    } finally {
      controller.abort();
    }
    const firstSync = new URL(urls.find((url) => url.includes("/sync"))!);
    expect(JSON.parse(firstSync.searchParams.get("filter")!)).toEqual({
      room: { timeline: { limit: 0 } },
    });
    expect(inboundCount).toBeGreaterThan(0);
  });

  it("does not advance Matrix sync after transient inbound rejection", async () => {
    const controller = new AbortController();
    const syncUrls: string[] = [];
    let syncCount = 0;
    const fetchImpl = async (input: RequestInfo | URL) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url.includes("/account/whoami"))
        return new Response(JSON.stringify({ user_id: "@bot:example.test" }));
      if (url.includes("/_matrix/client/v3/sync")) {
        syncUrls.push(url);
        syncCount += 1;
        if (syncCount >= 2) controller.abort();
        return new Response(
          JSON.stringify({
            next_batch: `batch-${String(syncCount)}`,
            rooms: {
              join: {
                "!room:example.test": {
                  state: {
                    events: [
                      {
                        type: "m.room.member",
                        state_key: "@bot:example.test",
                        content: { membership: "join" },
                      },
                      {
                        type: "m.room.member",
                        state_key: "@owner:example.test",
                        content: { membership: "join" },
                      },
                    ],
                  },
                  timeline: {
                    events: [
                      {
                        type: "m.room.message",
                        event_id: "$event-transient",
                        sender: "@owner:example.test",
                        content: { msgtype: "m.text", body: "retry" },
                      },
                    ],
                  },
                },
              },
            },
          }),
        );
      }
      throw new Error(`unexpected URL ${url}`);
    };
    const adapter = new MatrixAdapter({
      bindingId: "matrix-binding",
      homeserverUrl: "https://matrix.example.test",
      accessToken: "token",
      remoteUserId: "@owner:example.test",
      logger: { log: vi.fn() } as never,
      fetchImpl,
      lookupImpl: publicLookup,
    });
    try {
      await adapter.start({
        signal: controller.signal,
        onInbound: async () => false,
        onStatus: async (update) => {
          if (update.adapterStatePatch?.sync_since) controller.abort();
        },
      });
    } finally {
      controller.abort();
    }
    expect(syncUrls).toHaveLength(2);
    expect(new URL(syncUrls[1]!).searchParams.has("since")).toBe(false);
  });

  it("distinguishes AirGap preflight from an in-flight non-idempotent abort", async () => {
    resetNodeAirgapForTest();
    const calls = vi.fn();
    try {
      await expect(
        matrixRequest({
          homeserverUrl: "https://matrix.example.test",
          accessToken: "token",
          path: "/_matrix/client/v3/posts",
          method: "PUT",
          body: { body: "x" },
          activityKind: "text",
          nonIdempotentDelivery: true,
          lookupImpl: async () => {
            setNodeAirgapEnabled(true, "test", false);
            return [{ address: "8.8.8.8", family: 4 as const }];
          },
          fetchImpl: async () => {
            calls();
            return new Response("{}", { status: 200 });
          },
        }),
      ).rejects.toMatchObject({ name: "AirgapBlockedError" });
      expect(calls).not.toHaveBeenCalled();
    } finally {
      resetNodeAirgapForTest();
    }
    try {
      await expect(
        matrixRequest({
          homeserverUrl: "https://matrix.example.test",
          accessToken: "token",
          path: "/_matrix/client/v3/posts",
          method: "PUT",
          body: { body: "x" },
          activityKind: "text",
          nonIdempotentDelivery: true,
          lookupImpl: publicLookup,
          fetchImpl: async () => {
            setNodeAirgapEnabled(true, "test", false);
            throw new Error("aborted in flight");
          },
        }),
      ).rejects.toMatchObject({
        ambiguousDelivery: true,
        confirmedNotSent: false,
        retryable: false,
      });
    } finally {
      resetNodeAirgapForTest();
    }
  });

  it("rejects cached Mattermost channels when a frame labels them as a group", async () => {
    const controller = new AbortController();
    const listeners = new Map<string, (event: { data?: unknown }) => void>();
    const socket = {
      send: vi.fn(),
      close: vi.fn(),
      addEventListener: (
        type: string,
        listener: (event: { data?: unknown }) => void,
      ) => listeners.set(type, listener),
      removeEventListener: (type: string) => listeners.delete(type),
    };
    const inbound = vi.fn(async () => true);
    const fetchImpl = async (input: RequestInfo | URL) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url.includes("/users/me"))
        return new Response(JSON.stringify({ id: "bot" }));
      if (url.includes("/channels/direct"))
        return new Response(JSON.stringify({ id: "dm", type: "D" }));
      throw new Error(`unexpected URL ${url}`);
    };
    const adapter = new MattermostAdapter({
      bindingId: "mattermost-binding",
      serverUrl: "https://mattermost.example.test",
      accessToken: "token",
      botId: "bot",
      remoteUserId: "owner",
      initialState: { channel_id: "dm" },
      logger: { log: vi.fn() } as never,
      fetchImpl,
      lookupImpl: publicLookup,
      webSocketFactory: () => socket,
    });
    const start = adapter.start({
      signal: controller.signal,
      onInbound: inbound,
      onStatus: async () => undefined,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    listeners.get("open")?.({});
    await new Promise((resolve) => setTimeout(resolve, 0));
    listeners.get("message")?.({
      data: JSON.stringify({
        event: "posted",
        seq: 1,
        data: {
          channel_type: "G",
          post: JSON.stringify({
            id: "post-1",
            user_id: "owner",
            channel_id: "dm",
            message: "group frame",
          }),
        },
      }),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(inbound).not.toHaveBeenCalled();
    controller.abort();
    await start;
  });

  it("closes a Mattermost WebSocket socket at most once", async () => {
    clearNodeAirgapLedger();
    const listeners = new Map<string, (event: { data?: unknown }) => void>();
    const socket = {
      send: vi.fn(),
      close: vi.fn(),
      addEventListener: (
        type: string,
        listener: (event: { data?: unknown }) => void,
      ) => listeners.set(type, listener),
      removeEventListener: (type: string) => listeners.delete(type),
    };
    const client = new MattermostWebSocketClient({
      serverUrl: "https://mattermost.example.test",
      accessToken: "token",
      lookupImpl: publicLookup,
      factory: () => socket,
      onEvent: () => undefined,
    });
    const connecting = client.connect();
    await new Promise((resolve) => setTimeout(resolve, 0));
    listeners.get("error")?.({});
    await expect(connecting).rejects.toThrow();
    client.close();
    expect(socket.close).toHaveBeenCalledTimes(1);
    expect(getNodeAirgapSnapshot().activity_events.at(-1)?.state).toBe(
      "failed",
    );
  });

  it("preserves empty fences, long opening-line content, and plain whitespace", () => {
    const empty = splitCommonMarkMarkdown("```\n```\n" + "x".repeat(40), 24);
    expect(empty[0]).toBe("```\n```");
    const longOpening =
      "````very-long-language-name-that-must-survive\nbody text\n````";
    const longParts = splitCommonMarkMarkdown(longOpening, 24);
    expect(longParts.join("")).toContain(
      "very-long-language-name-that-must-survive",
    );
    expect(longParts.join("")).toContain("body text");
    expect(longParts.every((part) => part.length <= 24)).toBe(true);
    const plain = "leading  spaces\n\ntrailing   spaces";
    expect(splitCommonMarkMarkdown(plain, 8).join("")).toBe(plain);
  });

  it("matches four-character backtick and tilde fence closers", () => {
    for (const text of ["````ts\nbody\n````", "~~~~\nbody\n~~~~"]) {
      const parts = splitCommonMarkMarkdown(text, 12);
      expect(parts.length).toBeGreaterThan(1);
      expect(parts.every((part) => part.length <= 12)).toBe(true);
      expect(
        parts.every((part) =>
          (part.match(/(`{3,}|~{3,})/gu) ?? []).every(
            (fence) => fence.length >= 4,
          ),
        ),
      ).toBe(true);
    }
  });
});
