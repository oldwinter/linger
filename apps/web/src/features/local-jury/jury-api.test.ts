import { describe, expect, it, vi } from "vitest";

import {
  findSlashCommandCandidates,
  findSlashCommandQuery,
  parseSlashCommandSubmission,
  type ComposerSlashCommand,
} from "@/features/rooms/chat/message-composer-references";

import {
  createLocalJuryClient,
  getMagiSyncMetrics,
  LocalJuryApiError,
  MAX_JURY_LIST_ITEMS,
  MAX_JURY_TOPIC_RUNES,
  normalizeVerdictCardForRoom,
  runeLength,
  sanitizeAndClipRunes,
  sanitizeMultiline,
  sanitizeSingleLine,
  type JuryVerdictCard,
} from "./jury-api";

function makeCard(overrides: Partial<JuryVerdictCard> = {}): JuryVerdictCard {
  return {
    schema_version: 1,
    debate_id: "deb_1",
    topic: "Ship single-card verdicts?",
    jury_mode: "single_local_multi_persona",
    summary: "All jurors favor a collapsed single card.",
    verdict_label: "consensus",
    tallies: { support: 2, caution: 0, oppose: 0, abstain: 0 },
    jurors: [
      {
        persona_id: "pragmatic_architect",
        name: "Pragmatic Architect",
        role_label: "Architecture",
        model_id: "qwen3.5-9b",
        provider: "local",
        stance: "support",
        light: "green",
        headline: "Clean single-message contract.",
        latency_ms: 812.7,
      },
    ],
    consensus: ["One card avoids flooding the room."],
    divergences: [
      {
        topic: "Default rounds",
        positions: [{ personaId: "pragmatic_architect", stance: "1 round" }],
      },
    ],
    recommended_next_steps: ["Verify 24 GB guard"],
    rounds_completed: 1,
    total_tokens: 420,
    budget_exhausted: false,
    parse_mode: "structured",
    memory_guard: {
      constrained_24gb: true,
      max_active_debates: 1,
      effective_concurrency: 2,
      active_local_model_id: "qwen3.5-9b",
      multi_local_blocked: true,
      shared_prefix_cache_enabled: true,
      estimated_kv_delta_mib: 128,
    },
    details_collapsed_by_default: false,
    created_at: "2026-12-08T00:00:00Z",
    ...overrides,
  };
}

describe("normalizeVerdictCardForRoom", () => {
  it("clips >500 rune topics, rounds latency_ms, bounds lists, and collapses details", () => {
    const longTopic = "\u{1f680}".repeat(620);
    const manyItems = Array.from(
      { length: 20 },
      (_, i) => `item-${i}-${"x".repeat(450)}`,
    );
    const normalized = normalizeVerdictCardForRoom(
      makeCard({
        topic: `${longTopic}\u0000`,
        consensus: manyItems,
        airlock_redacted_count: 3,
      }),
    );

    expect(runeLength(normalized.topic)).toBeLessThanOrEqual(
      MAX_JURY_TOPIC_RUNES,
    );
    expect(normalized.topic.includes("\u0000")).toBe(false);
    expect(normalized.jurors[0]?.latency_ms).toBe(813);
    expect(normalized.consensus.length).toBe(MAX_JURY_LIST_ITEMS);
    expect(runeLength(normalized.consensus[0]!)).toBeLessThanOrEqual(400);
    expect(normalized.details_collapsed_by_default).toBe(true);
    expect(normalized.airlock_redacted_count).toBe(3);
  });

  it("omits zero or unset airlock_redacted_count instead of stamping unrelated room counts", () => {
    const withZero = normalizeVerdictCardForRoom(
      makeCard({ airlock_redacted_count: 0 }),
    );
    expect(withZero.airlock_redacted_count).toBeUndefined();

    const withTwo = normalizeVerdictCardForRoom(
      makeCard({ airlock_redacted_count: 2 }),
    );
    expect(withTwo.airlock_redacted_count).toBe(2);
  });

  it("aligns single-line control collapsing and multiline CRLF/CR normalization with TeamHub juryverdict (#1198)", () => {
    expect(
      sanitizeSingleLine("  qwen3\r\n9b\t4bit\u0000\u001f\u007f\u0085x  ", 80),
    ).toBe("qwen3 9b 4bit x");
    expect(sanitizeSingleLine("\r\n\t\u0007\u007f", 80, "fallback")).toBe(
      "fallback",
    );
    expect(
      sanitizeMultiline(
        "  line1\r\nline2\rline3\tcol\u0000\u0007\u001b\u007f\u0085  ",
        200,
      ),
    ).toBe("line1\nline2\nline3\tcol");
    expect(sanitizeAndClipRunes("topic\r\nline2\rline3", 100)).toBe(
      "topic\nline2\nline3",
    );

    const normalized = normalizeVerdictCardForRoom(
      makeCard({
        debate_id: "deb_1\r\nline2\t\u001f",
        topic: "Ship now?\r\nCompare trade-offs\rwith benchmarks",
        summary: "Line A\r\nLine B\rLine C\tindented\u0000\u0007\u007f",
        jurors: [
          {
            persona_id: "pragmatic\narchitect\r\t\u007f",
            name: "Pragmatic\r\nArchitect\t#1",
            role_label: "Lead\rArchitect\nTeam",
            model_id: "mlx-community/Qwen3\r\n8B\t4bit",
            provider: "local",
            stance: "support",
            light: "green",
            headline: "Clean contract.\r\nZero 400s.\rVerified\tok.",
            latency_ms: 410,
          },
        ],
        consensus: ["Keep guard\r\nPreserve\ttabs\rEnd"],
        recommended_next_steps: ["Step 1\r\nStep 2\rStep 3\u0085"],
        divergences: [
          {
            topic: "Rounds\r\nvs\rlatency",
            positions: [
              {
                personaId: "pragmatic\r\narchitect\t",
                stance: "1 round\r\nby default\r\tok\u001b",
              },
            ],
          },
        ],
        memory_guard: {
          constrained_24gb: true,
          max_active_debates: 1,
          effective_concurrency: 2,
          active_local_model_id: "mlx-community/Qwen3\r\n8B\t4bit\u0007",
          multi_local_blocked: true,
          shared_prefix_cache_enabled: true,
          estimated_kv_delta_mib: 128,
        },
      }),
    );

    // Single-line fields: CR/LF/tabs and control chars collapsed to single spaces.
    expect(normalized.debate_id).toBe("deb_1 line2");
    expect(normalized.jurors[0]?.persona_id).toBe("pragmatic architect");
    expect(normalized.jurors[0]?.name).toBe("Pragmatic Architect #1");
    expect(normalized.jurors[0]?.role_label).toBe("Lead Architect Team");
    expect(normalized.jurors[0]?.model_id).toBe("mlx-community/Qwen3 8B 4bit");
    expect(normalized.divergences[0]?.positions[0]?.personaId).toBe(
      "pragmatic architect",
    );
    expect(normalized.memory_guard.active_local_model_id).toBe(
      "mlx-community/Qwen3 8B 4bit",
    );

    // Multiline fields: CRLF and bare CR normalized to LF, tabs preserved, disallowed controls stripped.
    expect(normalized.topic).toBe(
      "Ship now?\nCompare trade-offs\nwith benchmarks",
    );
    expect(normalized.summary).toBe("Line A\nLine B\nLine C\tindented");
    expect(normalized.jurors[0]?.headline).toBe(
      "Clean contract.\nZero 400s.\nVerified\tok.",
    );
    expect(normalized.consensus).toEqual(["Keep guard\nPreserve\ttabs\nEnd"]);
    expect(normalized.recommended_next_steps).toEqual([
      "Step 1\nStep 2\nStep 3",
    ]);
    expect(normalized.divergences[0]?.topic).toBe("Rounds\nvs\nlatency");
    expect(normalized.divergences[0]?.positions[0]?.stance).toBe(
      "1 round\nby default\n\tok",
    );

    // Control-only active_local_model_id coerces to null instead of failing Go minRunes=1.
    const controlOnlyModel = normalizeVerdictCardForRoom(
      makeCard({
        memory_guard: {
          constrained_24gb: true,
          max_active_debates: 1,
          effective_concurrency: 2,
          active_local_model_id: " \r\n\t\u0000 ",
          multi_local_blocked: true,
          shared_prefix_cache_enabled: true,
          estimated_kv_delta_mib: 128,
        },
      }),
    );
    expect(controlOnlyModel.memory_guard.active_local_model_id).toBeNull();
  });
});

describe("createLocalJuryClient", () => {
  it("sends idempotency-key on postRoomVerdict and parses structured errors", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            message: { id: "msg_1", room_id: "room_1" },
            format: "html_card",
            verdict_card: makeCard(),
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: { code: "jury_busy", message: "Another debate is active" },
          }),
          { status: 429, headers: { "content-type": "application/json" } },
        ),
      );

    const client = createLocalJuryClient({
      baseUrl: "http://127.0.0.1:8080",
      fetchImpl: fetchMock,
    });

    const posted = await client.postRoomVerdict({
      roomId: "room_1",
      verdictCard: makeCard(),
      idempotencyKey: "idem-abc",
    });
    expect(posted.message.id).toBe("msg_1");
    const [, init] = fetchMock.mock.calls[0]!;
    expect((init?.headers as Record<string, string>)["idempotency-key"]).toBe(
      "idem-abc",
    );

    await expect(
      client.runDebate({
        topic: "Test",
        personas: [
          { presetId: "sharp_pm", modelId: "qwen3.5-9b", provider: "local" },
        ],
        rounds: 1,
      }),
    ).rejects.toMatchObject({
      name: LocalJuryApiError.name,
      status: 429,
      code: "jury_busy",
    });
  });

  it("parses chunked SSE progress and final result events in streamDebate", async () => {
    const encoder = new TextEncoder();
    const sseChunks = [
      "event: progress\ndata: null\n\n",
      'event: progress\ndata: {"kind":"turn_completed","debateId":"deb_1","totalTokensUsed":0,"turn":null}\n\n',
      'event: progress\ndata: {"kind":"turn_completed","debateId":"deb_1","totalTokensUsed":0,"turn":{"personaName":{}}}\n\n',
      'event: progress\ndata: {"kind":"round_started","debateId":"deb_1","totalRounds":2,"roundNumber":{}}\n\n',
      "event: error\ndata: null\n\n",
      "event: progress\ndata: {bad json}\n\n",
      'event: progress\ndata: {"kind":"round_started","debateId":"deb_1","roundNumber":1,"totalRounds":1}\n\n',
      'event: progress\ndata: {"kind":"turn_completed","debateId":"deb_1","turn":{"personaId":"sharp_pm","personaName":"Sharp PM","modelId":"qwen3","latencyMs":120},"totalTokensUsed":90}\n\n',
      `event: result\ndata: ${JSON.stringify({ debateId: "deb_1", topic: "Stream test", verdict_card: makeCard() })}\n\n`,
      "event: result\ndata: null\n\n",
    ];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of sseChunks) {
          controller.enqueue(encoder.encode(chunk));
        }
        controller.close();
      },
    });
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" },
      }),
    );

    const client = createLocalJuryClient({
      baseUrl: "http://127.0.0.1:8080",
      fetchImpl: fetchMock,
    });

    const events: string[] = [];
    const result = await client.streamDebate!(
      {
        topic: "Stream test",
        personas: [
          { presetId: "sharp_pm", modelId: "qwen3", provider: "local" },
          {
            presetId: "paranoid_security",
            modelId: "qwen3",
            provider: "local",
          },
        ],
        rounds: 1,
      },
      { onProgress: (ev) => events.push(ev.kind) },
    );

    expect(events).toEqual(["round_started", "turn_completed"]);
    expect(result.debateId).toBe("deb_1");
    expect(result.verdict_card?.topic).toBe("Ship single-card verdicts?");
  });
});

describe("room slash command parsing", () => {
  const commands: readonly ComposerSlashCommand[] = [
    {
      id: "jury",
      command: "/jury",
      title: "Local Jury",
      description: "Single-card verdict",
      keywords: ["debate", "verdict"],
      onSelect: vi.fn(),
    },
  ];

  it("matches leading slash queries and ignores paths inside prose", () => {
    expect(findSlashCommandQuery("/ju", 3)).toEqual({
      start: 0,
      end: 3,
      query: "ju",
    });
    expect(findSlashCommandQuery("check https://a.com/jury", 24)).toBeNull();
    expect(
      findSlashCommandCandidates(findSlashCommandQuery("/deb", 4), commands),
    ).toHaveLength(1);
    expect(
      parseSlashCommandSubmission("/jury Should we ship today?", commands),
    ).toMatchObject({
      command: { id: "jury" },
      remainder: "Should we ship today?",
    });
  });
});

describe("getMagiSyncMetrics", () => {
  const threeMagiJurors: JuryVerdictCard["jurors"] = [
    {
      persona_id: "magi_melchior",
      name: "MELCHIOR",
      role_label: "Empirical Verifier",
      model_id: "qwen3.5-9b",
      provider: "local",
      stance: "support",
      light: "green",
      headline: "Verified.",
      latency_ms: 400,
    },
    {
      persona_id: "magi_balthasar",
      name: "BALTHASAR",
      role_label: "Personal Vault Skeptic",
      model_id: "qwen3.5-9b",
      provider: "local",
      stance: "caution",
      light: "amber",
      headline: "Check recall.",
      latency_ms: 420,
    },
    {
      persona_id: "magi_casper",
      name: "CASPER",
      role_label: "Migration Architect",
      model_id: "qwen3.5-9b",
      provider: "local",
      stance: "oppose",
      light: "red",
      headline: "Defer.",
      latency_ms: 410,
    },
  ];

  it("distinguishes 3/3 support consensus, 2/3 caution/oppose alignment, 1-1-1 no_consensus, and 0/3 no_votes", () => {
    expect(
      getMagiSyncMetrics(
        makeCard({
          jurors: threeMagiJurors,
          tallies: { support: 3, caution: 0, oppose: 0, abstain: 0 },
          divergences: [],
        }),
      ),
    ).toEqual({
      kind: "consensus",
      leading: 3,
      total: 3,
      leadingStance: "support",
      divergences: 0,
    });

    expect(
      getMagiSyncMetrics(
        makeCard({
          jurors: threeMagiJurors,
          tallies: { support: 1, caution: 2, oppose: 0, abstain: 0 },
          divergences: [],
        }),
      ),
    ).toEqual({
      kind: "aligned",
      leading: 2,
      total: 3,
      leadingStance: "caution",
      divergences: 1,
    });

    expect(
      getMagiSyncMetrics(
        makeCard({
          jurors: threeMagiJurors,
          tallies: { support: 1, caution: 0, oppose: 2, abstain: 0 },
          divergences: [],
        }),
      ),
    ).toEqual({
      kind: "aligned",
      leading: 2,
      total: 3,
      leadingStance: "oppose",
      divergences: 1,
    });

    expect(
      getMagiSyncMetrics(
        makeCard({
          jurors: threeMagiJurors,
          tallies: { support: 1, caution: 1, oppose: 1, abstain: 0 },
          divergences: [],
        }),
      ),
    ).toEqual({
      kind: "no_consensus",
      leading: 1,
      total: 3,
      leadingStance: null,
      divergences: 2,
    });

    expect(
      getMagiSyncMetrics(
        makeCard({
          jurors: threeMagiJurors,
          tallies: { support: 0, caution: 0, oppose: 0, abstain: 3 },
          divergences: [],
        }),
      ),
    ).toEqual({
      kind: "no_votes",
      leading: 0,
      total: 3,
      leadingStance: null,
      divergences: 0,
    });
  });
});
