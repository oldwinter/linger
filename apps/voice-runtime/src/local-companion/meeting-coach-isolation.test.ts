import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import { voiceSpeechFromMetadata } from "../livekit-worker.js";
import { createAuthorizedMeetingCoachForwarder } from "../meeting-coach-forwarder.js";
import {
  startCompanionHttpServer,
  VOICE_COMPANION_BASE_PATH,
  VoiceCompanionService,
  type CompanionHttpServerHandle,
} from "./companion-service.js";

const tempDirs: string[] = [];
const activeServers: CompanionHttpServerHandle[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "linger-coach-iso-test-"));
  tempDirs.push(dir);
  return dir;
}

const silentLogger = createJsonLogger({
  service: "meeting-coach-isolation-test",
  write: () => {},
});

afterEach(async () => {
  while (activeServers.length > 0) {
    const server = activeServers.pop();
    if (server) {
      await server.close();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("Meeting Coach multi-user and session isolation (INC261210-H08)", () => {
  it("prevents unauthorized non-host local ASR sessions from sending transcripts or resets while keeping host UI compatible", async () => {
    const storageDir = await makeTempDir();
    const authToken = "coach-iso-secret-token";
    const service = new VoiceCompanionService({
      storageDir,
      asrEndpointUrl: "http://127.0.0.1:8765/asr",
      authToken,
      logger: silentLogger,
    });
    const handle = await startCompanionHttpServer(service);
    activeServers.push(handle);

    const authHeaders = {
      authorization: `Bearer ${authToken}`,
      "content-type": "application/json",
    };

    // 1. Authorized host owner starts a local ASR recording session.
    const hostMetadata = JSON.stringify({
      voice_session_created_at: "2026-12-14T00:00:00Z",
      voice_purpose: "hardware_control",
      speech: {
        provider: "local",
        computer_id: "comp_host",
        model_id: "sensevoice-small",
        tenant_id: "ten_1",
        owner_actor_id: "actor_alice",
        meeting_coach_enabled: true,
        meeting_coach_scope_key: "default",
        meeting_coach_owner_account_id: "account_alice",
      },
    });
    const hostSpeech = voiceSpeechFromMetadata(hostMetadata);
    const hostForwarder = createAuthorizedMeetingCoachForwarder({
      dictation: false,
      speech: hostSpeech,
      voiceSessionId: "voice_session_alice_1",
      baseUrl: handle.baseUrl,
      token: authToken,
    });
    expect(hostForwarder).toBeDefined();

    hostForwarder!.enqueue({
      id: "evt_alice_1",
      speaker: "Alice",
      text: "Our ARR reached $2.4M and we will deliver the SOC 2 report by Friday.",
      timestampMs: 5_000,
      isFinal: true,
    });

    // Host Web UI reads /meeting-coach/state without query scopeKey and sees Alice's cards.
    await vi.waitFor(async () => {
      const stateRes = await fetch(
        `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/state`,
        { headers: { authorization: `Bearer ${authToken}` } },
      );
      expect(stateRes.status).toBe(200);
      const state = (await stateRes.json()) as {
        cards: Array<{ speaker: string; sourceExcerpt: string }>;
        windowChunkCount: number;
      };
      expect(state.windowChunkCount).toBe(1);
      expect(state.cards.length).toBeGreaterThanOrEqual(1);
      expect(state.cards[0]?.speaker).toBe("Alice");
    });

    // 2. Non-host user Bob starts local ASR recording (meeting_coach_enabled: false and absent).
    const spyFetch = vi.fn<typeof fetch>();
    for (const bobMetadata of [
      JSON.stringify({
        voice_session_created_at: "2026-12-14T00:01:00Z",
        voice_purpose: "hardware_control",
        speech: {
          provider: "local",
          computer_id: "comp_bob",
          model_id: "sensevoice-small",
          tenant_id: "ten_1",
          owner_actor_id: "actor_bob",
          meeting_coach_enabled: false,
        },
      }),
      JSON.stringify({
        voice_session_created_at: "2026-12-14T00:01:00Z",
        voice_purpose: "hardware_control",
        speech: {
          provider: "local",
          computer_id: "comp_bob",
          model_id: "sensevoice-small",
          tenant_id: "ten_1",
          owner_actor_id: "actor_bob",
        },
      }),
    ]) {
      const bobForwarder = createAuthorizedMeetingCoachForwarder({
        dictation: false,
        speech: voiceSpeechFromMetadata(bobMetadata),
        voiceSessionId: "voice_session_bob_1",
        baseUrl: handle.baseUrl,
        token: authToken,
        fetchImpl: spyFetch,
      });
      expect(bobForwarder).toBeUndefined();
    }
    expect(spyFetch).toHaveBeenCalledTimes(0);

    // 3. Defense-in-depth: even a direct loopback write/reset from another owner or unscoped writer
    //    cannot poison or reset Alice's owner-bound default partition.
    const bobChunkRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/chunks`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          scopeKey: "default",
          ownerAccountId: "account_bob",
          sessionId: "voice_session_bob_1",
          speaker: "Bob",
          text: "Poisoned budget $99M and fake commitment we will cancel launch.",
          timestampMs: 9_000,
        }),
      },
    );
    expect(bobChunkRes.status).toBe(403);

    const bobClaimResetRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/reset`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          scopeKey: "default",
          ownerAccountId: "account_bob",
          sessionId: "voice_session_bob_1",
          claimSession: true,
        }),
      },
    );
    expect(bobClaimResetRes.status).toBe(403);

    const unscopedChunkRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/chunks`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          speaker: "Sneaky",
          text: "Injected $500k without owner or session.",
          timestampMs: 9_500,
        }),
      },
    );
    expect(unscopedChunkRes.status).toBe(403);

    const bobReadRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/state?ownerAccountId=account_bob`,
      { headers: { authorization: `Bearer ${authToken}` } },
    );
    expect(bobReadRes.status).toBe(403);

    // Alice's host Meeting Coach state remains untouched with zero poisoned cards.
    const hostStateAfterAttackRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/state`,
      { headers: { authorization: `Bearer ${authToken}` } },
    );
    expect(hostStateAfterAttackRes.status).toBe(200);
    const hostStateAfterAttack = (await hostStateAfterAttackRes.json()) as {
      cards: Array<{ speaker: string; sourceExcerpt: string }>;
      windowChunkCount: number;
    };
    expect(hostStateAfterAttack.windowChunkCount).toBe(1);
    expect(
      hostStateAfterAttack.cards.every((card) => card.speaker === "Alice"),
    ).toBe(true);

    // 4. Host Web UI manual reset (empty body) clears cards without breaking Alice's active session.
    const manualResetRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/reset`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${authToken}` },
      },
    );
    expect(manualResetRes.status).toBe(200);

    hostForwarder!.enqueue({
      id: "evt_alice_2",
      speaker: "Alice",
      text: "Updated NRR target is 125% for Q4.",
      timestampMs: 12_000,
      isFinal: true,
    });
    await vi.waitFor(async () => {
      const stateRes = await fetch(
        `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/state`,
        { headers: { authorization: `Bearer ${authToken}` } },
      );
      const state = (await stateRes.json()) as {
        cards: Array<{ sourceExcerpt: string }>;
        windowChunkCount: number;
      };
      expect(state.windowChunkCount).toBe(1);
      expect(
        state.cards.some((card) => card.sourceExcerpt.includes("125%")),
      ).toBe(true);
    });

    // 5. Closing Alice's session releases and resets cleanly.
    hostForwarder!.close();
    await vi.waitFor(async () => {
      const stateRes = await fetch(
        `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/state`,
        { headers: { authorization: `Bearer ${authToken}` } },
      );
      const state = (await stateRes.json()) as {
        cards: unknown[];
        windowChunkCount: number;
      };
      expect(state.windowChunkCount).toBe(0);
      expect(state.cards).toHaveLength(0);
    });
  });

  it("isolates concurrent scopeKey partitions completely and blocks cross-session writes or resets", async () => {
    const storageDir = await makeTempDir();
    const authToken = "coach-multi-scope-secret";
    const service = new VoiceCompanionService({
      storageDir,
      asrEndpointUrl: "http://127.0.0.1:8765/asr",
      authToken,
      logger: silentLogger,
    });
    const handle = await startCompanionHttpServer(service);
    activeServers.push(handle);

    const headers = {
      authorization: `Bearer ${authToken}`,
      "content-type": "application/json",
    };

    // Claim two distinct scopes concurrently.
    const claimAlice = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/reset`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          scopeKey: "account:alice",
          ownerAccountId: "account_alice",
          sessionId: "sess_alice_1",
          claimSession: true,
        }),
      },
    );
    expect(claimAlice.status).toBe(200);

    const claimBob = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/reset`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          scopeKey: "account:bob",
          ownerAccountId: "account_bob",
          sessionId: "sess_bob_1",
          claimSession: true,
        }),
      },
    );
    expect(claimBob.status).toBe(200);

    // Ingest confidential chunks into each scope.
    const ingestAlice = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/chunks`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          scopeKey: "account:alice",
          ownerAccountId: "account_alice",
          sessionId: "sess_alice_1",
          speaker: "Alice",
          text: "Alice confidential ARR is $1.5M.",
          timestampMs: 2_000,
        }),
      },
    );
    expect(ingestAlice.status).toBe(200);
    const aliceChunkData = (await ingestAlice.json()) as {
      emittedCards: Array<{ id: string }>;
    };
    const aliceCardId = aliceChunkData.emittedCards[0]!.id;

    const ingestBob = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/chunks`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          scopeKey: "account:bob",
          ownerAccountId: "account_bob",
          sessionId: "sess_bob_1",
          speaker: "Bob",
          text: "Bob confidential SLA is 99.95%.",
          timestampMs: 2_000,
        }),
      },
    );
    expect(ingestBob.status).toBe(200);

    // Pinning and quiet-mode on Alice's scope must never leak to Bob or default.
    expect(
      (
        await fetch(
          `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/cards/${aliceCardId}/pin`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              pinned: true,
              scopeKey: "account:alice",
              ownerAccountId: "account_alice",
              sessionId: "sess_alice_1",
            }),
          },
        )
      ).status,
    ).toBe(200);

    expect(
      (
        await fetch(
          `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/mode`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              quietMode: true,
              scopeKey: "account:alice",
              ownerAccountId: "account_alice",
              sessionId: "sess_alice_1",
            }),
          },
        )
      ).status,
    ).toBe(200);

    // Verify strict state isolation across account:alice, account:bob, and default.
    const aliceStateRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/state?scopeKey=account:alice&ownerAccountId=account_alice&sessionId=sess_alice_1`,
      { headers: { authorization: `Bearer ${authToken}` } },
    );
    expect(aliceStateRes.status).toBe(200);
    const aliceState = (await aliceStateRes.json()) as {
      quietMode: boolean;
      cards: Array<{ speaker: string }>;
      pinnedCardIds: string[];
    };
    expect(aliceState.quietMode).toBe(true);
    expect(aliceState.pinnedCardIds).toContain(aliceCardId);
    expect(aliceState.cards.length).toBeGreaterThanOrEqual(1);
    expect(aliceState.cards.every((c) => c.speaker === "Alice")).toBe(true);

    const bobStateRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/state?scopeKey=account:bob&ownerAccountId=account_bob&sessionId=sess_bob_1`,
      { headers: { authorization: `Bearer ${authToken}` } },
    );
    expect(bobStateRes.status).toBe(200);
    const bobState = (await bobStateRes.json()) as {
      quietMode: boolean;
      cards: Array<{ speaker: string }>;
      pinnedCardIds: string[];
    };
    expect(bobState.quietMode).toBe(false);
    expect(bobState.pinnedCardIds).toHaveLength(0);
    expect(bobState.cards.length).toBeGreaterThanOrEqual(1);
    expect(bobState.cards.every((c) => c.speaker === "Bob")).toBe(true);

    const defaultState = (await (
      await fetch(
        `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/state`,
        { headers: { authorization: `Bearer ${authToken}` } },
      )
    ).json()) as { cards: unknown[]; windowChunkCount: number };
    expect(defaultState.cards).toHaveLength(0);
    expect(defaultState.windowChunkCount).toBe(0);

    // Reading Alice's non-default scope without ownerAccountId is rejected with 403.
    expect(
      (
        await fetch(
          `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/state?scopeKey=account:alice&sessionId=sess_other`,
          { headers: { authorization: `Bearer ${authToken}` } },
        )
      ).status,
    ).toBe(403);

    // Reading Alice's scope with matching owner but missing or mismatched sessionId returns empty state (zero leakage).
    for (const query of [
      "scopeKey=account:alice&ownerAccountId=account_alice",
      "scopeKey=account:alice&ownerAccountId=account_alice&sessionId=sess_other",
    ]) {
      const hiddenReadRes = await fetch(
        `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/state?${query}`,
        { headers: { authorization: `Bearer ${authToken}` } },
      );
      expect(hiddenReadRes.status).toBe(200);
      const hiddenRead = (await hiddenReadRes.json()) as {
        quietMode: boolean;
        cards: unknown[];
        pinnedCardIds: unknown[];
        windowChunkCount: number;
      };
      expect(hiddenRead.quietMode).toBe(false);
      expect(hiddenRead.cards).toHaveLength(0);
      expect(hiddenRead.pinnedCardIds).toHaveLength(0);
      expect(hiddenRead.windowChunkCount).toBe(0);
    }

    // Mismatched sessionId or missing sessionId on non-default active scope is rejected with 409.
    expect(
      (
        await fetch(
          `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/chunks`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              scopeKey: "account:alice",
              ownerAccountId: "account_alice",
              sessionId: "sess_alice_stale",
              speaker: "Alice",
              text: "Late stale chunk $10k",
              timestampMs: 4_000,
            }),
          },
        )
      ).status,
    ).toBe(409);

    expect(
      (
        await fetch(
          `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/reset`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              scopeKey: "account:alice",
              ownerAccountId: "account_alice",
              sessionId: "sess_alice_stale",
              releaseSession: true,
            }),
          },
        )
      ).status,
    ).toBe(409);

    expect(
      (
        await fetch(
          `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/reset`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              scopeKey: "account:alice",
              ownerAccountId: "account_alice",
            }),
          },
        )
      ).status,
    ).toBe(409);

    // Resetting Bob's scope leaves Alice's scope completely untouched.
    expect(
      (
        await fetch(
          `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/reset`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              scopeKey: "account:bob",
              ownerAccountId: "account_bob",
              sessionId: "sess_bob_1",
              releaseSession: true,
            }),
          },
        )
      ).status,
    ).toBe(200);

    const aliceStillIntactRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/state?scopeKey=account:alice&ownerAccountId=account_alice&sessionId=sess_alice_1`,
      { headers: { authorization: `Bearer ${authToken}` } },
    );
    expect(aliceStillIntactRes.status).toBe(200);
    const aliceStillIntact = (await aliceStillIntactRes.json()) as {
      cards: unknown[];
    };
    expect(aliceStillIntact.cards.length).toBeGreaterThanOrEqual(1);
  });

  it("blocks stale session takeover/close races and enforces bounded LRU eviction without read-side thrashing", async () => {
    const storageDir = await makeTempDir();
    const authToken = "coach-lru-race-secret";
    const service = new VoiceCompanionService({
      storageDir,
      asrEndpointUrl: "http://127.0.0.1:8765/asr",
      authToken,
      maxMeetingCoachScopes: 3,
      logger: silentLogger,
    });
    const handle = await startCompanionHttpServer(service);
    activeServers.push(handle);

    const headers = {
      authorization: `Bearer ${authToken}`,
      "content-type": "application/json",
    };

    // 1. Same host owner crash recovery: S2 replaces S1, then late S1 chunk & releaseSession are 409.
    expect(
      (
        await fetch(
          `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/reset`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              scopeKey: "default",
              ownerAccountId: "account_alice",
              sessionId: "voice_session_1",
              claimSession: true,
            }),
          },
        )
      ).status,
    ).toBe(200);

    expect(
      (
        await fetch(
          `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/reset`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              scopeKey: "default",
              ownerAccountId: "account_alice",
              sessionId: "voice_session_2",
              claimSession: true,
            }),
          },
        )
      ).status,
    ).toBe(200);

    expect(
      (
        await fetch(
          `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/chunks`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              scopeKey: "default",
              ownerAccountId: "account_alice",
              sessionId: "voice_session_2",
              speaker: "Alice",
              text: "Session 2 confirmed $800k budget.",
              timestampMs: 3_000,
            }),
          },
        )
      ).status,
    ).toBe(200);

    // Late S1 close and late S1 chunk are rejected with 409 and never wipe S2.
    expect(
      (
        await fetch(
          `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/chunks`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              scopeKey: "default",
              ownerAccountId: "account_alice",
              sessionId: "voice_session_1",
              speaker: "Alice",
              text: "Stale session 1 chunk $10k.",
              timestampMs: 3_500,
            }),
          },
        )
      ).status,
    ).toBe(409);

    expect(
      (
        await fetch(
          `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/reset`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              scopeKey: "default",
              ownerAccountId: "account_alice",
              sessionId: "voice_session_1",
              releaseSession: true,
            }),
          },
        )
      ).status,
    ).toBe(409);

    const s2State = (await (
      await fetch(
        `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/state`,
        { headers: { authorization: `Bearer ${authToken}` } },
      )
    ).json()) as {
      cards: Array<{ sourceExcerpt: string }>;
      windowChunkCount: number;
    };
    expect(s2State.windowChunkCount).toBe(1);
    expect(
      s2State.cards.some((card) => card.sourceExcerpt.includes("$800k")),
    ).toBe(true);

    // 2. Without ownerAccountId, a second session cannot steal an active session on the same scope.
    expect(
      (
        await fetch(
          `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/reset`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              scopeKey: "scope-1",
              sessionId: "s1",
              claimSession: true,
            }),
          },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(
          `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/reset`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              scopeKey: "scope-1",
              sessionId: "s2",
              claimSession: true,
            }),
          },
        )
      ).status,
    ).toBe(409);

    // 3. Populate up to maxMeetingCoachScopes (3), verify read probes do not evict, then test LRU.
    for (const scope of ["scope-1", "scope-2", "scope-3"]) {
      const res = await fetch(
        `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/chunks`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            scopeKey: scope,
            sessionId: scope === "scope-1" ? "s1" : `sess_${scope}`,
            speaker: scope,
            text: `Budget for ${scope} is $100k.`,
            timestampMs: 1_000,
          }),
        },
      );
      expect(res.status).toBe(200);
    }
    expect(service.meetingCoaches.getScopeCount()).toBe(3);

    // Read-side probes on unknown scopes must never allocate or evict active scopes.
    for (let i = 0; i < 10; i += 1) {
      const probeRes = await fetch(
        `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/state?scopeKey=probe-${i}`,
        { headers: { authorization: `Bearer ${authToken}` } },
      );
      expect(probeRes.status).toBe(200);
      const probe = (await probeRes.json()) as { cards: unknown[] };
      expect(probe.cards).toHaveLength(0);
    }
    expect(service.meetingCoaches.getScopeCount()).toBe(3);

    // Active non-default scopes are protected: when all maxScopes are active,
    // allocating scope-4 fails closed with 429 without evicting any active scope.
    const activeOverflowRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/chunks`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          scopeKey: "scope-4",
          sessionId: "sess_scope-4",
          speaker: "scope-4",
          text: "Budget for scope-4 is $400k.",
          timestampMs: 2_000,
        }),
      },
    );
    expect(activeOverflowRes.status).toBe(429);
    const activeOverflowBody = (await activeOverflowRes.json()) as {
      error: { code: string };
    };
    expect(activeOverflowBody.error.code).toBe("resource_exhausted");
    expect(service.meetingCoaches.getScopeCount()).toBe(3);
    expect(service.meetingCoaches.getEngineForScope("scope-1")).toBeDefined();
    expect(service.meetingCoaches.getEngineForScope("scope-2")).toBeDefined();
    expect(service.meetingCoaches.getEngineForScope("scope-3")).toBeDefined();
    expect(service.meetingCoaches.getEngineForScope("scope-4")).toBeUndefined();

    // Release active sessions so scopes become idle, touch scope-1 so idle scope-2
    // is the LRU candidate, then verify idle LRU eviction allows allocating scope-4.
    for (const [scope, sid] of [
      ["scope-1", "s1"],
      ["scope-2", "sess_scope-2"],
      ["scope-3", "sess_scope-3"],
    ] as const) {
      expect(
        (
          await fetch(
            `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/reset`,
            {
              method: "POST",
              headers,
              body: JSON.stringify({
                scopeKey: scope,
                sessionId: sid,
                releaseSession: true,
              }),
            },
          )
        ).status,
      ).toBe(200);
    }

    expect(
      (
        await fetch(
          `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/state?scopeKey=scope-1`,
          { headers: { authorization: `Bearer ${authToken}` } },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(
          `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/chunks`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              scopeKey: "scope-4",
              sessionId: "sess_scope-4",
              speaker: "scope-4",
              text: "Budget for scope-4 is $400k.",
              timestampMs: 2_000,
            }),
          },
        )
      ).status,
    ).toBe(200);

    expect(service.meetingCoaches.getScopeCount()).toBe(3);
    expect(service.meetingCoaches.getEngineForScope("scope-2")).toBeUndefined();
    expect(service.meetingCoaches.getEngineForScope("scope-1")).toBeDefined();
    expect(service.meetingCoaches.getEngineForScope("scope-3")).toBeDefined();
    expect(service.meetingCoaches.getEngineForScope("scope-4")).toBeDefined();
    // Default host partition is never evicted by non-default LRU churn.
    expect(service.meetingCoaches.getState().windowChunkCount).toBe(1);

    // 4. Malformed / prototype-pollution scope identifiers and conflicting params return 400.
    for (const badScope of ["__proto__", "constructor", "bad/scope"]) {
      const res = await fetch(
        `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/state?scopeKey=${encodeURIComponent(badScope)}`,
        { headers: { authorization: `Bearer ${authToken}` } },
      );
      expect(res.status).toBe(400);
    }
    expect(
      (
        await fetch(
          `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/reset?scopeKey=scope-1`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({ scopeKey: "scope-3" }),
          },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(
          `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/reset`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({ claimSession: true }),
          },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(
          `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/reset`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              sessionId: "s1",
              claimSession: true,
              releaseSession: true,
            }),
          },
        )
      ).status,
    ).toBe(400);
  });

  it("blocks #1181 non-default scope read/mode/pin bypasses and setQuietMode LRU eviction hijack while keeping default UI compatible", async () => {
    const storageDir = await makeTempDir();
    const authToken = "coach-1181-regression-secret";
    const maxScopes = 3;
    const service = new VoiceCompanionService({
      storageDir,
      asrEndpointUrl: "http://127.0.0.1:8765/asr",
      authToken,
      maxMeetingCoachScopes: maxScopes,
      logger: silentLogger,
    });
    const handle = await startCompanionHttpServer(service);
    activeServers.push(handle);

    const headers = {
      authorization: `Bearer ${authToken}`,
      "content-type": "application/json",
    };

    // Baseline: Alice claims a bound non-default scope and ingests confidential content.
    expect(
      (
        await fetch(
          `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/reset`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              scopeKey: "account:acct_alice",
              ownerAccountId: "acct_alice",
              sessionId: "sess_alice_1",
              claimSession: true,
            }),
          },
        )
      ).status,
    ).toBe(200);

    const aliceChunkRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/chunks`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          scopeKey: "account:acct_alice",
          ownerAccountId: "acct_alice",
          sessionId: "sess_alice_1",
          speaker: "Alice",
          text: "Our ARR hit $2.4M and we will deliver SOC 2 report by Friday.",
          timestampMs: 5_000,
        }),
      },
    );
    expect(aliceChunkRes.status).toBe(200);
    const aliceChunkJson = (await aliceChunkRes.json()) as {
      emittedCards: Array<{ id: string }>;
    };
    expect(aliceChunkJson.emittedCards.length).toBeGreaterThanOrEqual(1);
    const aliceCardId = aliceChunkJson.emittedCards[0]!.id;

    const baselineRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/state?scopeKey=account:acct_alice&ownerAccountId=acct_alice&sessionId=sess_alice_1`,
      { headers: { authorization: `Bearer ${authToken}` } },
    );
    expect(baselineRes.status).toBe(200);
    const baseline = (await baselineRes.json()) as {
      quietMode: boolean;
      cards: Array<{ id: string }>;
      pinnedCardIds: string[];
      windowChunkCount: number;
    };
    expect(baseline.windowChunkCount).toBe(1);
    expect(baseline.cards.length).toBeGreaterThanOrEqual(1);
    expect(baseline.quietMode).toBe(false);
    expect(baseline.pinnedCardIds).toHaveLength(0);

    // Control: sessionless/ownerless reset on non-default scope is rejected with 403.
    const controlResetRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/reset`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ scopeKey: "account:acct_alice" }),
      },
    );
    expect(controlResetRes.status).toBe(403);

    // PROBE 1: GET /state without ownerAccountId or with wrong owner returns 403;
    // with matching owner but missing/mismatched sessionId leaks zero chunks/cards.
    for (const forbiddenQuery of [
      "scopeKey=account:acct_alice",
      "scopeKey=account:acct_alice&sessionId=sess_alice_1",
      "scopeKey=account:acct_alice&ownerAccountId=acct_mallory&sessionId=sess_alice_1",
    ]) {
      const res = await fetch(
        `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/state?${forbiddenQuery}`,
        { headers: { authorization: `Bearer ${authToken}` } },
      );
      expect(res.status).toBe(403);
      const body = (await res.json()) as {
        error: { code: string };
        cards?: unknown[];
      };
      expect(body.error.code).toBe("forbidden");
      expect(body.cards).toBeUndefined();
    }

    for (const noSessionOrWrongSessionQuery of [
      "scopeKey=account:acct_alice&ownerAccountId=acct_alice",
      "scopeKey=account:acct_alice&ownerAccountId=acct_alice&sessionId=sess_stale",
    ]) {
      const res = await fetch(
        `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/state?${noSessionOrWrongSessionQuery}`,
        { headers: { authorization: `Bearer ${authToken}` } },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        quietMode: boolean;
        cards: unknown[];
        pinnedCardIds: unknown[];
        windowChunkCount: number;
      };
      expect(body.windowChunkCount).toBe(0);
      expect(body.cards).toHaveLength(0);
      expect(body.pinnedCardIds).toHaveLength(0);
      expect(body.quietMode).toBe(false);
    }

    // PROBE 2: POST /mode without owner or with wrong owner returns 403;
    // with matching owner but missing/mismatched sessionId returns 409; Alice's quietMode stays false.
    for (const forbiddenBody of [
      { scopeKey: "account:acct_alice", quietMode: true },
      {
        scopeKey: "account:acct_alice",
        sessionId: "sess_alice_1",
        quietMode: true,
      },
      {
        scopeKey: "account:acct_alice",
        ownerAccountId: "acct_mallory",
        sessionId: "sess_alice_1",
        quietMode: true,
      },
    ]) {
      const res = await fetch(
        `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/mode`,
        {
          method: "POST",
          headers,
          body: JSON.stringify(forbiddenBody),
        },
      );
      expect(res.status).toBe(403);
      expect(
        ((await res.json()) as { error: { code: string } }).error.code,
      ).toBe("forbidden");
    }

    for (const conflictBody of [
      {
        scopeKey: "account:acct_alice",
        ownerAccountId: "acct_alice",
        quietMode: true,
      },
      {
        scopeKey: "account:acct_alice",
        ownerAccountId: "acct_alice",
        sessionId: "sess_wrong",
        quietMode: true,
      },
    ]) {
      const res = await fetch(
        `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/mode`,
        {
          method: "POST",
          headers,
          body: JSON.stringify(conflictBody),
        },
      );
      expect(res.status).toBe(409);
      expect(
        ((await res.json()) as { error: { code: string } }).error.code,
      ).toBe("conflict");
    }

    // PROBE 3: POST /cards/:id/pin without owner or wrong owner returns 403;
    // with matching owner but missing/mismatched sessionId returns 409; Alice's pin stays false.
    for (const forbiddenBody of [
      { scopeKey: "account:acct_alice", pinned: true },
      {
        scopeKey: "account:acct_alice",
        sessionId: "sess_alice_1",
        pinned: true,
      },
      {
        scopeKey: "account:acct_alice",
        ownerAccountId: "acct_mallory",
        sessionId: "sess_alice_1",
        pinned: true,
      },
    ]) {
      const res = await fetch(
        `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/cards/${aliceCardId}/pin`,
        {
          method: "POST",
          headers,
          body: JSON.stringify(forbiddenBody),
        },
      );
      expect(res.status).toBe(403);
      expect(
        ((await res.json()) as { error: { code: string } }).error.code,
      ).toBe("forbidden");
    }

    for (const conflictBody of [
      {
        scopeKey: "account:acct_alice",
        ownerAccountId: "acct_alice",
        pinned: true,
      },
      {
        scopeKey: "account:acct_alice",
        ownerAccountId: "acct_alice",
        sessionId: "sess_wrong",
        pinned: true,
      },
    ]) {
      const res = await fetch(
        `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/cards/${aliceCardId}/pin`,
        {
          method: "POST",
          headers,
          body: JSON.stringify(conflictBody),
        },
      );
      expect(res.status).toBe(409);
      expect(
        ((await res.json()) as { error: { code: string } }).error.code,
      ).toBe("conflict");
    }

    // PROBE 4A: Ownerless POST /mode floods on unknown non-default scopes are rejected with 403
    // and never allocate or evict any partition.
    for (let i = 0; i < maxScopes * 2; i += 1) {
      const res = await fetch(
        `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/mode`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            scopeKey: `dummy-no-owner-${i}`,
            quietMode: true,
          }),
        },
      );
      expect(res.status).toBe(403);
      expect(
        ((await res.json()) as { error: { code: string } }).error.code,
      ).toBe("forbidden");
    }
    expect(service.meetingCoaches.getScopeCount()).toBe(1);

    // PROBE 4B: Forged-owner POST /mode floods only allocate/evict idle dummy scopes
    // and NEVER evict Alice's active bound partition.
    for (let i = 0; i < maxScopes * 2; i += 1) {
      const res = await fetch(
        `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/mode`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            scopeKey: `dummy-mallory-${i}`,
            ownerAccountId: "acct_mallory",
            sessionId: `forged_sess_${i}`,
            quietMode: true,
          }),
        },
      );
      expect(res.status).toBe(200);
      expect(service.meetingCoaches.getScopeCount()).toBeLessThanOrEqual(
        maxScopes,
      );
    }
    expect(
      service.meetingCoaches.getEngineForScope("account:acct_alice"),
    ).toBeDefined();

    // PROBE 4C: Even filling all remaining slots with active sessions cannot evict Alice;
    // any further allocation fails closed with 429 resource_exhausted.
    for (const [scopeKey, sessionId] of [
      ["account:mallory-1", "sess_mallory_1"],
      ["account:mallory-2", "sess_mallory_2"],
    ] as const) {
      expect(
        (
          await fetch(
            `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/reset`,
            {
              method: "POST",
              headers,
              body: JSON.stringify({
                scopeKey,
                ownerAccountId: "acct_mallory",
                sessionId,
                claimSession: true,
              }),
            },
          )
        ).status,
      ).toBe(200);
    }
    expect(service.meetingCoaches.getScopeCount()).toBe(maxScopes);

    for (const overflowReq of [
      {
        path: "/meeting-coach/mode",
        body: {
          scopeKey: "account:mallory-overflow-mode",
          ownerAccountId: "acct_mallory",
          quietMode: true,
        },
      },
      {
        path: "/meeting-coach/reset",
        body: {
          scopeKey: "account:mallory-overflow-claim",
          ownerAccountId: "acct_mallory",
          sessionId: "sess_mallory_3",
          claimSession: true,
        },
      },
    ]) {
      const res = await fetch(
        `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}${overflowReq.path}`,
        {
          method: "POST",
          headers,
          body: JSON.stringify(overflowReq.body),
        },
      );
      expect(res.status).toBe(429);
      expect(
        ((await res.json()) as { error: { code: string } }).error.code,
      ).toBe("resource_exhausted");
    }

    // Alice's active partition, chunks, cards, quietMode, and pin state remain completely intact.
    const aliceAfterAttackRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/state?scopeKey=account:acct_alice&ownerAccountId=acct_alice&sessionId=sess_alice_1`,
      { headers: { authorization: `Bearer ${authToken}` } },
    );
    expect(aliceAfterAttackRes.status).toBe(200);
    const aliceAfterAttack = (await aliceAfterAttackRes.json()) as {
      quietMode: boolean;
      cards: Array<{ id: string }>;
      pinnedCardIds: string[];
      windowChunkCount: number;
    };
    expect(aliceAfterAttack.windowChunkCount).toBe(1);
    expect(aliceAfterAttack.cards.length).toBe(baseline.cards.length);
    expect(aliceAfterAttack.quietMode).toBe(false);
    expect(aliceAfterAttack.pinnedCardIds).toHaveLength(0);

    // Mallory still cannot hijack Alice's scope with claimSession.
    const malloryHijackRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/reset`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          scopeKey: "account:acct_alice",
          ownerAccountId: "acct_mallory",
          sessionId: "sess_mallory_hijack",
          claimSession: true,
        }),
      },
    );
    expect(malloryHijackRes.status).toBe(403);

    // Host single-user default scope remains 100% backward compatible even while
    // bound to an owner/session and while non-default capacity is completely full.
    expect(
      (
        await fetch(
          `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/reset`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              scopeKey: "default",
              ownerAccountId: "acct_host",
              sessionId: "sess_host_1",
              claimSession: true,
            }),
          },
        )
      ).status,
    ).toBe(200);

    const hostChunkRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/chunks`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          scopeKey: "default",
          ownerAccountId: "acct_host",
          sessionId: "sess_host_1",
          speaker: "Host",
          text: "Host NRR is 120% with $500k pipeline.",
          timestampMs: 7_000,
        }),
      },
    );
    expect(hostChunkRes.status).toBe(200);
    const hostCardId = (
      (await hostChunkRes.json()) as { emittedCards: Array<{ id: string }> }
    ).emittedCards[0]!.id;

    // Default Web UI calls omit scopeKey, ownerAccountId, and sessionId.
    expect(
      (
        await fetch(
          `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/mode`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({ quietMode: true }),
          },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(
          `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/cards/${hostCardId}/pin`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({ pinned: true }),
          },
        )
      ).status,
    ).toBe(200);
    const hostStateRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/state`,
      { headers: { authorization: `Bearer ${authToken}` } },
    );
    expect(hostStateRes.status).toBe(200);
    const hostState = (await hostStateRes.json()) as {
      quietMode: boolean;
      pinnedCardIds: string[];
      windowChunkCount: number;
    };
    expect(hostState.quietMode).toBe(true);
    expect(hostState.pinnedCardIds).toContain(hostCardId);
    expect(hostState.windowChunkCount).toBe(1);

    // Explicit wrong owner/session on default scope is still rejected.
    expect(
      (
        await fetch(
          `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/mode`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              ownerAccountId: "acct_mallory",
              quietMode: false,
            }),
          },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(
          `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/cards/${hostCardId}/pin`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              sessionId: "sess_host_stale",
              pinned: false,
            }),
          },
        )
      ).status,
    ).toBe(409);

    // Empty-body manual reset on default scope still succeeds.
    expect(
      (
        await fetch(
          `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/reset`,
          {
            method: "POST",
            headers: { authorization: `Bearer ${authToken}` },
          },
        )
      ).status,
    ).toBe(200);
  });
});
