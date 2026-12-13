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
    const aliceState = (await (
      await fetch(
        `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/state?scopeKey=account:alice&ownerAccountId=account_alice`,
        { headers: { authorization: `Bearer ${authToken}` } },
      )
    ).json()) as {
      quietMode: boolean;
      cards: Array<{ speaker: string }>;
      pinnedCardIds: string[];
    };
    expect(aliceState.quietMode).toBe(true);
    expect(aliceState.pinnedCardIds).toContain(aliceCardId);
    expect(aliceState.cards.length).toBeGreaterThanOrEqual(1);
    expect(aliceState.cards.every((c) => c.speaker === "Alice")).toBe(true);

    const bobState = (await (
      await fetch(
        `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/state?scopeKey=account:bob&ownerAccountId=account_bob`,
        { headers: { authorization: `Bearer ${authToken}` } },
      )
    ).json()) as {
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

    // Reading Alice's scope with a mismatched sessionId returns empty state (zero leakage).
    const wrongSessionRead = (await (
      await fetch(
        `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/state?scopeKey=account:alice&sessionId=sess_other`,
        { headers: { authorization: `Bearer ${authToken}` } },
      )
    ).json()) as { cards: unknown[]; windowChunkCount: number };
    expect(wrongSessionRead.cards).toHaveLength(0);
    expect(wrongSessionRead.windowChunkCount).toBe(0);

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

    const aliceStillIntact = (await (
      await fetch(
        `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/state?scopeKey=account:alice`,
        { headers: { authorization: `Bearer ${authToken}` } },
      )
    ).json()) as { cards: unknown[] };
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

    // Touch scope-1 so scope-2 becomes the LRU candidate, then add scope-4.
    await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/state?scopeKey=scope-1`,
      { headers: { authorization: `Bearer ${authToken}` } },
    );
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
});
