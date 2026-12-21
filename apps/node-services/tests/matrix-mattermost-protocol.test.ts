import { describe, expect, it } from "vitest";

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
      }),
    ).rejects.toMatchObject({ intentCasConflict: true });
  });
});
