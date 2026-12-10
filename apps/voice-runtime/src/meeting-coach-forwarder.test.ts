import { describe, expect, it, vi } from "vitest";

import {
  createMeetingCoachChunkForwarder,
  MEETING_COACH_CHUNKS_PATH,
  MEETING_COACH_RESET_PATH,
  type MeetingCoachForwardDropReason,
} from "./meeting-coach-forwarder.js";

describe("createMeetingCoachChunkForwarder", () => {
  it("rejects non-loopback relay URLs and malformed bearer tokens", () => {
    expect(() =>
      createMeetingCoachChunkForwarder({
        baseUrl: "https://remote.example.com",
        token: "secret-token",
      }),
    ).toThrow(/loopback/iu);

    expect(() =>
      createMeetingCoachChunkForwarder({
        baseUrl: "http://127.0.0.1:4319",
        token: "bad\ntoken",
      }),
    ).toThrow(/token is invalid/iu);
  });

  it("resets on start before forwarding normalized chunks serially and resets on close", async () => {
    const requests: Array<{
      url: string;
      authorization: string | null;
      redirect: RequestRedirect | undefined;
      body: Record<string, unknown>;
    }> = [];

    const forwarder = createMeetingCoachChunkForwarder({
      baseUrl: "http://127.0.0.1:4319/some/prefix",
      token: "internal-token",
      fetchImpl: async (input, init) => {
        const headers = new Headers(init?.headers);
        requests.push({
          url:
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.toString()
                : input.url,
          authorization: headers.get("authorization"),
          redirect: init?.redirect,
          body: JSON.parse(
            typeof init?.body === "string" ? init.body : "{}",
          ) as Record<string, unknown>,
        });
        return new Response(JSON.stringify({ emittedCards: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    forwarder.enqueue({
      id: "evt_1",
      speaker: "   ",
      text: "  ",
      timestampMs: 1_000,
    });
    forwarder.enqueue({
      id: "x".repeat(120),
      speaker: "",
      text: "We need SOC 2 compliance before signing the $50k contract.",
      timestampMs: 2_500.4,
      isFinal: true,
    });
    forwarder.enqueue({
      id: "evt_2",
      speaker: "Alice",
      text: "Confirmed, I will send the revised DPA by Friday.",
      timestampMs: 4_000,
      isFinal: true,
    });

    await vi.waitFor(() => {
      expect(requests).toHaveLength(3);
    });

    expect(requests[0]).toEqual({
      url: `http://127.0.0.1:4319${MEETING_COACH_RESET_PATH}`,
      authorization: "Bearer internal-token",
      redirect: "error",
      body: {},
    });
    expect(requests[1]).toEqual({
      url: `http://127.0.0.1:4319${MEETING_COACH_CHUNKS_PATH}`,
      authorization: "Bearer internal-token",
      redirect: "error",
      body: {
        id: "x".repeat(80),
        speaker: "Speaker",
        text: "We need SOC 2 compliance before signing the $50k contract.",
        timestampMs: 2_500,
        isFinal: true,
      },
    });
    expect(requests[2]?.body).toMatchObject({
      id: "evt_2",
      speaker: "Alice",
      timestampMs: 4_000,
      isFinal: true,
    });

    forwarder.close();
    await vi.waitFor(() => {
      expect(requests).toHaveLength(4);
    });
    expect(requests[3]).toEqual({
      url: `http://127.0.0.1:4319${MEETING_COACH_RESET_PATH}`,
      authorization: "Bearer internal-token",
      redirect: "error",
      body: {},
    });
  });

  it("drops the oldest queued chunk when the queue is full and survives HTTP or network failures", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const seenTexts: string[] = [];
    const drops: Array<{
      reason: MeetingCoachForwardDropReason;
      status?: number;
    }> = [];
    let callIndex = 0;

    const forwarder = createMeetingCoachChunkForwarder({
      baseUrl: "http://127.0.0.1:4319",
      token: "internal-token",
      maxQueued: 2,
      resetOnStart: false,
      resetOnClose: false,
      onDrop: (reason, status) => {
        drops.push({ reason, ...(status !== undefined ? { status } : {}) });
      },
      fetchImpl: async (_input, init) => {
        const parsed = JSON.parse(
          typeof init?.body === "string" ? init.body : "{}",
        ) as {
          text: string;
        };
        seenTexts.push(parsed.text);
        callIndex += 1;
        if (callIndex === 1) {
          await firstGate;
          return new Response(null, { status: 503 });
        }
        if (callIndex === 2) {
          throw new Error("connection refused");
        }
        return new Response("{}", { status: 200 });
      },
    });

    // Chunk 1 starts draining immediately; chunks 2, 3 fill the queue; chunk 4 evicts chunk 2.
    forwarder.enqueue({ speaker: "A", text: "chunk-1", timestampMs: 1_000 });
    forwarder.enqueue({ speaker: "A", text: "chunk-2", timestampMs: 2_000 });
    forwarder.enqueue({ speaker: "A", text: "chunk-3", timestampMs: 3_000 });
    forwarder.enqueue({ speaker: "A", text: "chunk-4", timestampMs: 4_000 });

    releaseFirst();

    await vi.waitFor(() => {
      expect(seenTexts).toEqual(["chunk-1", "chunk-3", "chunk-4"]);
    });

    expect(drops).toContainEqual({ reason: "queue_full" });
    expect(drops).toContainEqual({ reason: "http_error", status: 503 });
    expect(drops).toContainEqual({ reason: "network_error" });

    forwarder.close();
    forwarder.enqueue({ speaker: "A", text: "chunk-5", timestampMs: 5_000 });
    expect(drops).toContainEqual({ reason: "closed" });
  });

  it("aborts an in-flight chunk request when closed and clears stale queued chunks on explicit reset()", async () => {
    let inFlightChunkAborted = false;
    const seenUrls: string[] = [];
    const seenChunkTexts: string[] = [];

    const forwarder = createMeetingCoachChunkForwarder({
      baseUrl: "http://127.0.0.1:4319",
      token: "internal-token",
      resetOnStart: false,
      resetOnClose: false,
      fetchImpl: (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        seenUrls.push(url);
        if (url.endsWith(MEETING_COACH_RESET_PATH)) {
          return Promise.resolve(new Response("{}", { status: 200 }));
        }
        const parsed = JSON.parse(
          typeof init?.body === "string" ? init.body : "{}",
        ) as { text: string };
        seenChunkTexts.push(parsed.text);
        if (parsed.text === "stale-in-flight") {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => {
                inFlightChunkAborted = true;
                reject(new DOMException("Aborted", "AbortError"));
              },
              { once: true },
            );
          });
        }
        return Promise.resolve(new Response("{}", { status: 200 }));
      },
    });

    forwarder.enqueue({
      speaker: "Alice",
      text: "stale-in-flight",
      timestampMs: 1_000,
    });
    forwarder.enqueue({
      speaker: "Alice",
      text: "stale-queued",
      timestampMs: 2_000,
    });
    await Promise.resolve();

    // Explicit reset cancels the in-flight chunk, drops stale-queued, sends /reset,
    // and then cleanly forwards chunks from the new meeting session.
    forwarder.reset();
    forwarder.enqueue({
      speaker: "Bob",
      text: "fresh-meeting-chunk",
      timestampMs: 3_000,
    });

    await vi.waitFor(() => {
      expect(inFlightChunkAborted).toBe(true);
      expect(seenChunkTexts).toEqual([
        "stale-in-flight",
        "fresh-meeting-chunk",
      ]);
    });
    expect(seenUrls).toEqual([
      `http://127.0.0.1:4319${MEETING_COACH_CHUNKS_PATH}`,
      `http://127.0.0.1:4319${MEETING_COACH_RESET_PATH}`,
      `http://127.0.0.1:4319${MEETING_COACH_CHUNKS_PATH}`,
    ]);

    forwarder.close();
  });

  it("aborts an in-flight chunk request immediately when closed", async () => {
    let aborted = false;
    const forwarder = createMeetingCoachChunkForwarder({
      baseUrl: "http://127.0.0.1:4319",
      token: "internal-token",
      resetOnStart: false,
      resetOnClose: false,
      fetchImpl: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              aborted = true;
              reject(new DOMException("Aborted", "AbortError"));
            },
            { once: true },
          );
        }),
    });

    forwarder.enqueue({ speaker: "Alice", text: "hello", timestampMs: 1_000 });
    await Promise.resolve();
    forwarder.close();

    await vi.waitFor(() => {
      expect(aborted).toBe(true);
    });
  });
});
