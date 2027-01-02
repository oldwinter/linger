// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  createLocalJuryClient,
  normalizeVerdictCardForRoom,
  type JuryVerdictCard,
  type LocalJuryClient,
} from "./jury-api";
import { JuryComposerDialog } from "./jury-composer-dialog";

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  vi.restoreAllMocks();
});

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("Local Jury null-safety & double-post lock (#1280)", () => {
  it("normalizes verdict cards when Go omits or sends null for slices, memory_guard, and scalar fields", () => {
    const nullishCard = {
      schema_version: 1,
      debate_id: null,
      topic: null,
      jury_mode: "single_local",
      summary: null,
      verdict_label: "conditional",
      tallies: { support: 1, oppose: 0, conditional: 1, abstain: 0 },
      jurors: null,
      consensus: null,
      divergences: null,
      recommended_next_steps: null,
      rounds_completed: 2,
      total_tokens: 420,
      budget_exhausted: false,
      parse_mode: "json",
      memory_guard: null,
      details_collapsed_by_default: true,
      created_at: "2026-12-15T00:00:00Z",
    } as unknown as JuryVerdictCard;

    const normalized = normalizeVerdictCardForRoom(nullishCard);
    expect(normalized.jurors).toEqual([]);
    expect(normalized.consensus).toEqual([]);
    expect(normalized.divergences).toEqual([]);
    expect(normalized.recommended_next_steps).toEqual([]);
    expect(normalized.debate_id).toBe("debate");
    expect(normalized.topic).toBe("Jury topic");
    expect(normalized.summary).toBe("No synthesis summary returned.");
    expect(normalized.memory_guard.active_local_model_id).toBeNull();
    expect(normalized.memory_guard.estimated_kv_delta_mib).toBe(0);

    const cardWithNullPositions = {
      ...normalized,
      divergences: [{ topic: "Caching strategy", positions: null }, null],
    } as unknown as JuryVerdictCard;
    const normalizedDiv = normalizeVerdictCardForRoom(cardWithNullPositions);
    expect(normalizedDiv.divergences).toEqual([
      { topic: "Caching strategy", positions: [] },
    ]);
  });

  it("starts a single jury stream, skips null turns and localizes a missing result", async () => {
    await setLanguage("zh-CN");
    const messages = zhCN.localJury;
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              stream = controller;
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const client = createLocalJuryClient({ fetchImpl });
    client.getGuardStatus = vi.fn().mockResolvedValue(null);
    render(
      <JuryComposerDialog
        client={client}
        initialTopic="Discuss the launch"
        onClose={vi.fn()}
        roomId="room-1"
      />,
    );
    const run = await screen.findByRole("button", {
      name: messages.juryRunAction,
    });
    await waitFor(() => expect(run).toBeEnabled());
    act(() => {
      run.click();
      run.click();
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith(
      expect.stringContaining("/v0/local-arena/debates/stream"),
      expect.objectContaining({ method: "POST" }),
    );
    const progress = (turn: unknown) =>
      "event: progress\ndata: " +
      JSON.stringify({
        kind: "turn_completed",
        debateId: "deb_1",
        totalTokensUsed: 4,
        turn,
      }) +
      "\n\n";
    stream.enqueue(
      new TextEncoder().encode(
        progress(null) +
          progress({
            personaId: "pm",
            personaName: "PM",
            modelId: "local",
            latencyMs: 37,
          }),
      ),
    );
    expect(await screen.findByText("PM · 37 ms")).toBeVisible();
    stream.close();
    expect(
      await screen.findByText(messages.juryErrorStreamIncomplete),
    ).toBeVisible();
    expect(run).toBeEnabled();

    // Both kinds of failed retry should release the same synchronous lock.
    fetchImpl.mockResolvedValueOnce(
      new Response(null, { headers: { "content-type": "text/event-stream" } }),
    );
    fireEvent.click(run);
    expect(
      await screen.findByText(messages.juryErrorStreamEmpty),
    ).toBeVisible();
    fetchImpl.mockResolvedValueOnce(
      new Response("event: error\ndata: {}\n\n", {
        headers: { "content-type": "text/event-stream" },
      }),
    );
    fireEvent.click(run);
    expect(
      await screen.findByText(messages.juryErrorStreamFailed),
    ).toBeVisible();
  });

  it("prevents duplicate POST /jury-verdicts on same-frame double-click in JuryComposerDialog", async () => {
    const postDeferred = createDeferred<{
      message: { id: string; room_id: string };
      verdict_card: JuryVerdictCard;
    }>();
    const postSpy = vi.fn(() => postDeferred.promise);
    const onPosted = vi.fn();
    const onClose = vi.fn();

    const completedCard = normalizeVerdictCardForRoom({
      schema_version: 1,
      debate_id: "deb-lock-1",
      topic: "Rollout readiness",
      jury_mode: "single_local_multi_persona",
      summary: "Proceed with staged canary.",
      verdict_label: "consensus",
      tallies: { support: 2, caution: 0, oppose: 0, abstain: 0 },
      jurors: [
        {
          persona_id: "pragmatic_architect",
          name: "Pragmatic Architect",
          role_label: "Architecture",
          model_id: "qwen3-8b",
          provider: "local",
          stance: "support",
          light: "green",
          headline: "Proceed with staged canary.",
          latency_ms: 140,
        },
      ],
      consensus: null as unknown as JuryVerdictCard["consensus"],
      divergences: null as unknown as JuryVerdictCard["divergences"],
      recommended_next_steps:
        null as unknown as JuryVerdictCard["recommended_next_steps"],
      rounds_completed: 1,
      total_tokens: 200,
      budget_exhausted: false,
      parse_mode: "structured",
      memory_guard: null as unknown as JuryVerdictCard["memory_guard"],
      details_collapsed_by_default: true,
      created_at: "2026-12-15T00:00:00Z",
    });

    const client: LocalJuryClient = {
      getGuardStatus: vi.fn(async () => ({
        host_total_memory_bytes: 24 * 1024 ** 3,
        constrained_16gb: false,
        constrained_24gb: true,
        max_active_debates: 1,
        active_debates: 0,
        max_concurrency: 2,
        max_distinct_local_models: 1,
        active_local_model_bytes: 6 * 1024 ** 3,
        heavy_model_single_concurrency: false,
        default_max_tokens_per_turn: 384,
        hard_max_tokens_per_turn: 512,
        default_max_total_tokens: 4000,
        hard_max_total_tokens: 6000,
        estimated_kv_budget_ceiling_mib: 307,
      })),
      runDebate: vi.fn(async () => ({
        debateId: "deb-lock-1",
        topic: "Rollout readiness",
        verdict_card: completedCard,
      })),
      postRoomVerdict: postSpy as unknown as LocalJuryClient["postRoomVerdict"],
    };

    render(
      <JuryComposerDialog
        client={client}
        initialTopic="Rollout readiness"
        onClose={onClose}
        onPosted={onPosted}
        roomId="room-1"
      />,
    );

    const runBtn = await screen.findByRole("button", { name: /^run jury$/i });
    await waitFor(() => expect(runBtn).toBeEnabled());
    fireEvent.click(runBtn);

    const postBtn = await screen.findByRole("button", {
      name: /^post single card to room$/i,
    });
    fireEvent.click(postBtn);
    fireEvent.click(postBtn);

    await waitFor(() => expect(postSpy).toHaveBeenCalledTimes(1));

    postDeferred.resolve({
      message: { id: "msg-jury-1", room_id: "room-1" },
      verdict_card: completedCard,
    });
    await waitFor(() => expect(onPosted).toHaveBeenCalledWith("msg-jury-1"));
    expect(postSpy).toHaveBeenCalledTimes(1);
  });
});
