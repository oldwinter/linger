import { describe, expect, it } from "vitest";
import type { WebRoute } from "@e2e-dev/web";

import {
  MOCK_DESIGN_ROOM_ID,
  MOCK_PRIMARY_ROOM_ID,
  MOCK_TENANT_ID,
  MockTeamHub,
  type MockMessage,
  type MockRoom,
} from "./mock-teamhub";

interface CapturedResponse {
  aborted: boolean;
  body?: string | Uint8Array;
  json?: unknown;
  status: number;
}

async function sendMockRequest(
  mock: MockTeamHub,
  input: {
    body?: unknown;
    headers?: Record<string, string>;
    method: string;
    path: string;
  },
): Promise<CapturedResponse> {
  const captured: CapturedResponse = { aborted: false, status: 0 };
  const route: WebRoute = {
    request: {
      headers: input.headers ?? {},
      method: input.method,
      postData:
        input.body === undefined ? undefined : JSON.stringify(input.body),
      url: `http://127.0.0.1:3000${input.path}`,
    },
    async abort() {
      captured.aborted = true;
    },
    async continue() {},
    async fallback() {},
    async fetch() {
      throw new Error("not implemented");
    },
    async fulfill(response) {
      captured.status = response.status ?? 200;
      if ("json" in response && response.json !== undefined) {
        captured.json = response.json;
      }
      if ("body" in response && response.body !== undefined) {
        captured.body = response.body;
      }
    },
  };
  await mock.handle(route);
  return captured;
}

describe("MockTeamHub room capabilities and idempotency alignment", () => {
  it("exposes supports_membership_review: true on built-in and created rooms while allowing false override", async () => {
    const mock = new MockTeamHub();

    const listRes = await sendMockRequest(mock, {
      method: "GET",
      path: `/v0/tenants/${MOCK_TENANT_ID}/rooms`,
    });
    expect(listRes.status).toBe(200);
    const listed = (listRes.json as { items: MockRoom[] }).items;
    expect(listed.length).toBeGreaterThanOrEqual(4);
    for (const room of listed) {
      expect(room.supports_membership_review).toBe(true);
    }

    const createRes = await sendMockRequest(mock, {
      body: { name: "QA Room" },
      method: "POST",
      path: `/v0/tenants/${MOCK_TENANT_ID}/rooms`,
    });
    expect(createRes.status).toBe(201);
    expect((createRes.json as MockRoom).supports_membership_review).toBe(true);

    // Explicit legacy fallback override remains testable.
    const primary = mock.rooms.find(
      (room) => room.id === MOCK_PRIMARY_ROOM_ID,
    )!;
    primary.supports_membership_review = false;
    const detailRes = await sendMockRequest(mock, {
      method: "GET",
      path: `/v0/rooms/${MOCK_PRIMARY_ROOM_ID}`,
    });
    expect(detailRes.status).toBe(200);
    expect((detailRes.json as MockRoom).supports_membership_review).toBe(false);
  });

  it("replays identical message on duplicate Idempotency-Key and scopes by account and room", async () => {
    const mock = new MockTeamHub({ accountId: "account-alpha" });
    const initialCount =
      mock.messagesByRoom.get(MOCK_PRIMARY_ROOM_ID)?.length ?? 0;
    const primaryRoom = mock.rooms.find(
      (room) => room.id === MOCK_PRIMARY_ROOM_ID,
    )!;
    const initialSeq = primaryRoom.latest_room_seq;

    const first = await sendMockRequest(mock, {
      body: { raw_message: "Idempotent payload" },
      headers: { "Idempotency-Key": "idem-shared-key" },
      method: "POST",
      path: `/v0/rooms/${MOCK_PRIMARY_ROOM_ID}/messages`,
    });
    expect(first.status).toBe(201);
    const firstMsg = first.json as MockMessage;

    // Replay with lowercase header name (as Playwright provides).
    const replay = await sendMockRequest(mock, {
      body: { raw_message: "Idempotent payload" },
      headers: { "idempotency-key": "idem-shared-key" },
      method: "POST",
      path: `/v0/rooms/${MOCK_PRIMARY_ROOM_ID}/messages`,
    });
    expect(replay.status).toBe(201);
    const replayedMsg = replay.json as MockMessage;
    expect(replayedMsg).toEqual(firstMsg);
    expect(mock.messagesByRoom.get(MOCK_PRIMARY_ROOM_ID)?.length).toBe(
      initialCount + 1,
    );
    expect(primaryRoom.latest_room_seq).toBe(initialSeq + 1);

    // Same key in a different room creates a distinct message.
    const otherRoom = await sendMockRequest(mock, {
      body: { raw_message: "Other room payload" },
      headers: { "idempotency-key": "idem-shared-key" },
      method: "POST",
      path: `/v0/rooms/${MOCK_DESIGN_ROOM_ID}/messages`,
    });
    expect(otherRoom.status).toBe(201);
    expect((otherRoom.json as MockMessage).id).not.toBe(firstMsg.id);

    // Same key under a different account creates a distinct message.
    mock.accountId = "account-beta";
    const otherAccount = await sendMockRequest(mock, {
      body: { raw_message: "Other account payload" },
      headers: { "idempotency-key": "idem-shared-key" },
      method: "POST",
      path: `/v0/rooms/${MOCK_PRIMARY_ROOM_ID}/messages`,
    });
    expect(otherAccount.status).toBe(201);
    expect((otherAccount.json as MockMessage).id).not.toBe(firstMsg.id);
    expect(mock.messagesByRoom.get(MOCK_PRIMARY_ROOM_ID)?.length).toBe(
      initialCount + 2,
    );
  });

  it("validates inline expected_membership when supports_membership_review is enabled", async () => {
    const mock = new MockTeamHub();
    const membersRes = await sendMockRequest(mock, {
      method: "GET",
      path: `/v0/rooms/${MOCK_PRIMARY_ROOM_ID}/members`,
    });
    const members = (
      membersRes.json as {
        items: Array<{ actor: { id: string }; joined_at: string }>;
      }
    ).items;
    const expected = members.map((member) => ({
      actor_id: member.actor.id,
      joined_at: member.joined_at,
    }));

    const okRes = await sendMockRequest(mock, {
      body: { expected_membership: expected, raw_message: "Reviewed send" },
      headers: { "idempotency-key": "idem-reviewed-ok" },
      method: "POST",
      path: `/v0/rooms/${MOCK_PRIMARY_ROOM_ID}/messages`,
    });
    expect(okRes.status).toBe(201);

    const staleRes = await sendMockRequest(mock, {
      body: {
        expected_membership: [{ actor_id: "actor-owner", joined_at: "stale" }],
        raw_message: "Stale audience send",
      },
      headers: { "idempotency-key": "idem-reviewed-stale" },
      method: "POST",
      path: `/v0/rooms/${MOCK_PRIMARY_ROOM_ID}/messages`,
    });
    expect(staleRes.status).toBe(409);
    expect((staleRes.json as { error: { code: string } }).error.code).toBe(
      "ROOM_MEMBERS_CHANGED",
    );
  });

  it("rejects present-but-blank Idempotency-Key with 400 and conflicting replay payload with 409 (P2-3)", async () => {
    const mock = new MockTeamHub();
    const primaryRoom = mock.rooms.find(
      (room) => room.id === MOCK_PRIMARY_ROOM_ID,
    )!;
    const initialCount =
      mock.messagesByRoom.get(MOCK_PRIMARY_ROOM_ID)?.length ?? 0;
    const initialSeq = primaryRoom.latest_room_seq;

    for (const blankValue of ["", "   "]) {
      const blankRes = await sendMockRequest(mock, {
        body: { raw_message: "Blank key payload" },
        headers: { "Idempotency-Key": blankValue },
        method: "POST",
        path: `/v0/rooms/${MOCK_PRIMARY_ROOM_ID}/messages`,
      });
      expect(blankRes.status).toBe(400);
      expect((blankRes.json as { error: { code: string } }).error.code).toBe(
        "INVALID_IDEMPOTENCY_KEY",
      );
    }
    expect(mock.messagesByRoom.get(MOCK_PRIMARY_ROOM_ID)?.length).toBe(
      initialCount,
    );
    expect(primaryRoom.latest_room_seq).toBe(initialSeq);

    const first = await sendMockRequest(mock, {
      body: {
        raw_message: "Original payload",
        segments: [{ content: "Original payload", type: "text" }],
      },
      headers: { "Idempotency-Key": "idem-conflict-check" },
      method: "POST",
      path: `/v0/rooms/${MOCK_PRIMARY_ROOM_ID}/messages`,
    });
    expect(first.status).toBe(201);
    const firstMsg = first.json as MockMessage;

    // Identical payload with reordered keys replays 201 cleanly.
    const identicalReordered = await sendMockRequest(mock, {
      body: {
        segments: [{ type: "text", content: "Original payload" }],
        raw_message: "Original payload",
      },
      headers: { "idempotency-key": "idem-conflict-check" },
      method: "POST",
      path: `/v0/rooms/${MOCK_PRIMARY_ROOM_ID}/messages`,
    });
    expect(identicalReordered.status).toBe(201);
    expect(identicalReordered.json).toEqual(firstMsg);

    // Reusing the same Idempotency-Key with a changed payload returns 409
    // without mutating room history or room sequence.
    const conflict = await sendMockRequest(mock, {
      body: {
        raw_message: "Mutated payload",
        segments: [{ content: "Mutated payload", type: "text" }],
      },
      headers: { "idempotency-key": "idem-conflict-check" },
      method: "POST",
      path: `/v0/rooms/${MOCK_PRIMARY_ROOM_ID}/messages`,
    });
    expect(conflict.status).toBe(409);
    expect((conflict.json as { error: { code: string } }).error.code).toBe(
      "IDEMPOTENCY_KEY_REUSED",
    );
    expect(mock.messagesByRoom.get(MOCK_PRIMARY_ROOM_ID)?.length).toBe(
      initialCount + 1,
    );
    expect(primaryRoom.latest_room_seq).toBe(initialSeq + 1);
  });

  it("excludes expected_membership from Idempotency-Key payload fingerprint parity with Go", async () => {
    const mock = new MockTeamHub();
    const initialCount =
      mock.messagesByRoom.get(MOCK_PRIMARY_ROOM_ID)?.length ?? 0;

    const first = await sendMockRequest(mock, {
      body: {
        expected_membership: [
          { actor_id: "actor-owner", joined_at: "2026-11-15T09:00:00.000Z" },
          {
            actor_id: "actor-research",
            joined_at: "2026-11-15T09:00:00.000Z",
          },
        ],
        raw_message: "Reviewed audience retry payload",
        segments: [
          { content: "Reviewed audience retry payload", type: "text" },
        ],
      },
      headers: { "Idempotency-Key": "idem-membership-replay" },
      method: "POST",
      path: `/v0/rooms/${MOCK_PRIMARY_ROOM_ID}/messages`,
    });
    expect(first.status).toBe(201);
    const firstMsg = first.json as MockMessage;

    const membershipChangedReplay = await sendMockRequest(mock, {
      body: {
        expected_membership: [
          { actor_id: "actor-owner", joined_at: "2026-12-30T10:00:00.000Z" },
        ],
        raw_message: "Reviewed audience retry payload",
        segments: [
          { content: "Reviewed audience retry payload", type: "text" },
        ],
      },
      headers: { "idempotency-key": "idem-membership-replay" },
      method: "POST",
      path: `/v0/rooms/${MOCK_PRIMARY_ROOM_ID}/messages`,
    });
    expect(membershipChangedReplay.status).toBe(201);
    expect(membershipChangedReplay.json).toEqual(firstMsg);
    expect(mock.messagesByRoom.get(MOCK_PRIMARY_ROOM_ID)?.length).toBe(
      initialCount + 1,
    );

    const omittedMembershipReplay = await sendMockRequest(mock, {
      body: {
        raw_message: "Reviewed audience retry payload",
        segments: [
          { content: "Reviewed audience retry payload", type: "text" },
        ],
      },
      headers: { "Idempotency-Key": "idem-membership-replay" },
      method: "POST",
      path: `/v0/rooms/${MOCK_PRIMARY_ROOM_ID}/messages`,
    });
    expect(omittedMembershipReplay.status).toBe(201);
    expect(omittedMembershipReplay.json).toEqual(firstMsg);
    expect(mock.messagesByRoom.get(MOCK_PRIMARY_ROOM_ID)?.length).toBe(
      initialCount + 1,
    );
  });
});
