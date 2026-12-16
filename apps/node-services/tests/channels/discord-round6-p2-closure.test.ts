import { afterEach, describe, expect, it, vi } from "vitest";

import { resetNodeAirgapForTest } from "../../src/airgap-runtime.js";
import type { AdapterStatusWriteOutcome } from "../../src/channels/adapter.js";
import type { OutboundRunnerState } from "../../src/channels/outbound-delivery-helpers.js";
import { runConditionalAdapterStatusClear } from "../../src/channels/outbound-delivery-wal.js";
import {
  DISCORD_MAX_TEXT_CHARS,
  DiscordBotAdapter,
  splitDiscordText,
} from "../../src/channels/providers/discord/index.js";
import { buildAdapterStatusReport } from "../../src/channels/supervisor-room-state.js";
import type { InternalIMChannelStatusReport } from "../../src/channels/teamhub-client.js";
import {
  BOT_ID,
  ControlledSocket,
  OWNER_ID,
  VALID_DISCORD_TOKEN,
  silentLogger,
} from "./discord-round6-helpers.js";

function assertStrictDiscordMarkdownChunks(chunks: readonly string[]): void {
  expect(chunks.length).toBeGreaterThanOrEqual(1);
  for (const chunk of chunks) {
    expect(chunk.length).toBeGreaterThan(0);
    expect(chunk.length).toBeLessThanOrEqual(DISCORD_MAX_TEXT_CHARS);
    const lines = chunk.split("\n");
    let openChar: "`" | "~" | undefined;
    let openLen = 0;
    let bodyHasNonWs = false;
    for (const line of lines) {
      if (openChar !== undefined) {
        const closeRe =
          openChar === "~"
            ? /^[ \t]{0,3}(~{3,})[ \t]*$/
            : /^[ \t]{0,3}(`{3,})[ \t]*$/;
        const close = closeRe.exec(line)?.[1];
        if (close && close.length >= openLen) {
          expect(bodyHasNonWs).toBe(true);
          openChar = undefined;
          openLen = 0;
          bodyHasNonWs = false;
        } else if (line.trim().length > 0) {
          bodyHasNonWs = true;
        }
      } else {
        const open = /^[ \t]{0,3}(?:(`{3,})([^`\n]*)|(~{3,})([^\n]*))$/.exec(
          line,
        );
        const marker = open?.[1] ?? open?.[3];
        if (marker) {
          openChar = marker.startsWith("~") ? "~" : "`";
          openLen = marker.length;
          bodyHasNonWs = false;
        }
      }
    }
    expect(openChar).toBeUndefined();
  }
}

describe("PR #1603 Codex Round 6 — P2 closure (R6-P2-1, R6-P2-2)", () => {
  afterEach(() => {
    vi.useRealTimers();
    resetNodeAirgapForTest();
  });

  it("R6-P2-1a: disconnect while conditional connected recovery is in flight aborts internal snapshot retry so new DISCORD_NETWORK_ERROR is never overwritten", async () => {
    const sock = new ControlledSocket();
    let dbStatus: "starting" | "connected" | "error" = "starting";
    let dbErrorCode: string | undefined;

    let releaseFirstClear!: () => void;
    const firstClearGate = new Promise<void>((resolve) => {
      releaseFirstClear = resolve;
    });
    let firstClearStarted!: () => void;
    const firstClearStartedGate = new Promise<void>((resolve) => {
      firstClearStarted = resolve;
    });

    const adapter = new DiscordBotAdapter({
      bindingId: "imc_r6_p2_1a",
      botToken: VALID_DISCORD_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      logger: silentLogger(),
      fetchImpl: async () => Response.json({ url: "wss://gateway.discord.gg" }),
      webSocketFactory: () => {
        queueMicrotask(() => sock.bootReady("sess_r6_p2_1a"));
        return sock;
      },
      sleepImpl: async (_ms, sig) => {
        await new Promise<void>((resolve) => {
          if (sig?.aborted) {
            resolve();
            return;
          }
          sig?.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    });

    const runner: OutboundRunnerState = {
      bindingId: "imc_r6_p2_1a",
      adapter,
      roomId: "room_r6_p2",
      persistedOutboundRoomId: "room_r6_p2",
      outboundRoomEpoch: 1,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 1,
      pendingCard: undefined,
    };

    const recordedConnectedPuts: InternalIMChannelStatusReport[] = [];
    const ac = new AbortController();
    const runPromise = adapter.start({
      signal: ac.signal,
      onInbound: async () => true,
      onStatus: async () => true,
      onStatusDetailed: (update, sig) =>
        runConditionalAdapterStatusClear(runner, update, {
          teamHub: { reportStatus: async () => true },
          signal: sig,
          buildReport: buildAdapterStatusReport,
          reportDetailed: async (
            _id,
            report,
          ): Promise<AdapterStatusWriteOutcome> => {
            if (report.runtime_status === "connected") {
              recordedConnectedPuts.push(report);
              if (recordedConnectedPuts.length === 1) {
                firstClearStarted();
                await firstClearGate;
                return {
                  ok: true,
                  runtimeCleared: false,
                  runtimeState: {
                    runtimeStatus: dbStatus,
                    ...(dbErrorCode ? { errorCode: dbErrorCode } : {}),
                  },
                };
              }
              dbStatus = "connected";
              dbErrorCode = undefined;
              return {
                ok: true,
                runtimeCleared: true,
                runtimeState: { runtimeStatus: "connected" },
              };
            }
            if (report.runtime_status === "error") {
              dbStatus = "error";
              dbErrorCode = report.runtime_error_code;
              return {
                ok: true,
                runtimeCleared: true,
                runtimeState: {
                  runtimeStatus: dbStatus,
                  ...(dbErrorCode ? { errorCode: dbErrorCode } : {}),
                },
              };
            }
            return { ok: true, runtimeCleared: true };
          },
        }),
    });

    await firstClearStartedGate;
    const genDuringReady = adapter.getConnectionGeneration();

    sock.close(1006, "network drop");
    await vi.waitFor(() => {
      expect(adapter.getConnectionGeneration()).toBeGreaterThan(genDuringReady);
      expect(dbStatus).toBe("error");
      expect(dbErrorCode).toBe("DISCORD_NETWORK_ERROR");
    });

    releaseFirstClear();
    await new Promise((r) => setTimeout(r, 30));

    expect(recordedConnectedPuts).toHaveLength(1);
    expect(dbStatus).toBe("error");
    expect(dbErrorCode).toBe("DISCORD_NETWORK_ERROR");

    ac.abort();
    await runPromise;
  });

  it("R6-P2-1b: cooldown-expiry conditional clear hitting 5xx retries with bounded exponential backoff in the same healthy epoch and cancels cleanly on disconnect", async () => {
    vi.useFakeTimers();
    const baseMs = Date.parse("2026-12-16T10:30:00.000Z");
    vi.setSystemTime(baseMs);

    const t1Ms = baseMs + 2_000;
    let dbStatus: "error" | "connected" = "error";
    let dbErrorCode: string | undefined = "DISCORD_NETWORK_ERROR";
    let connectedAttempts = 0;
    const attemptTimestamps: number[] = [];

    const sockA = new ControlledSocket();
    const adapterA = new DiscordBotAdapter({
      bindingId: "imc_r6_p2_1b_a",
      botToken: VALID_DISCORD_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialCooldownUntilMs: t1Ms,
      recoveryRetryBaseDelayMs: 1_000,
      recoveryRetryMaxDelayMs: 8_000,
      maxRecoveryTransientRetries: 4,
      logger: silentLogger(),
      fetchImpl: async () => Response.json({ url: "wss://gateway.discord.gg" }),
      webSocketFactory: () => {
        queueMicrotask(() => sockA.bootReady("sess_r6_p2_1b_a"));
        return sockA;
      },
    });

    const acA = new AbortController();
    const runA = adapterA.start({
      signal: acA.signal,
      onInbound: async () => true,
      onStatus: async () => true,
      onStatusDetailed: async (update): Promise<AdapterStatusWriteOutcome> => {
        if (update.runtimeStatus === "connected") {
          connectedAttempts += 1;
          attemptTimestamps.push(Date.now() - baseMs);
          if (connectedAttempts <= 2) {
            return { ok: false, reason: "uncertain", status: 503 };
          }
          dbStatus = "connected";
          dbErrorCode = undefined;
          return {
            ok: true,
            runtimeCleared: true,
            runtimeState: { runtimeStatus: "connected" },
          };
        }
        return { ok: true, runtimeCleared: true };
      },
    });

    await vi.advanceTimersByTimeAsync(10);
    expect(connectedAttempts).toBe(0);

    await vi.advanceTimersByTimeAsync(2_100);
    expect(connectedAttempts).toBe(1);
    expect(dbStatus).toBe("error");

    await vi.advanceTimersByTimeAsync(1_050);
    expect(connectedAttempts).toBe(2);
    expect(dbStatus).toBe("error");

    await vi.advanceTimersByTimeAsync(2_050);
    expect(connectedAttempts).toBe(3);
    expect(dbStatus).toBe("connected");
    expect(dbErrorCode).toBeUndefined();
    expect(
      attemptTimestamps[1]! - attemptTimestamps[0]!,
    ).toBeGreaterThanOrEqual(1_000);
    expect(
      attemptTimestamps[2]! - attemptTimestamps[1]!,
    ).toBeGreaterThanOrEqual(2_000);

    acA.abort();
    await runA;
    expect(vi.getTimerCount()).toBe(0);

    const t2Ms = Date.now() + 1_000;
    let attemptsB = 0;
    let gatewayCallsB = 0;
    const sockB = new ControlledSocket();
    const adapterB = new DiscordBotAdapter({
      bindingId: "imc_r6_p2_1b_b",
      botToken: VALID_DISCORD_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialCooldownUntilMs: t2Ms,
      recoveryRetryBaseDelayMs: 1_000,
      recoveryRetryMaxDelayMs: 8_000,
      maxRecoveryTransientRetries: 4,
      logger: silentLogger(),
      fetchImpl: async () => {
        gatewayCallsB += 1;
        if (gatewayCallsB === 1) {
          return Response.json({ url: "wss://gateway.discord.gg" });
        }
        throw new Error("still offline");
      },
      webSocketFactory: () => {
        if (gatewayCallsB === 1) {
          queueMicrotask(() => sockB.bootReady("sess_r6_p2_1b_b"));
          return sockB;
        }
        throw new Error("socket offline");
      },
    });

    const acB = new AbortController();
    const runB = adapterB.start({
      signal: acB.signal,
      onInbound: async () => true,
      onStatus: async () => true,
      onStatusDetailed: async (update): Promise<AdapterStatusWriteOutcome> => {
        if (update.runtimeStatus === "connected") {
          attemptsB += 1;
          return { ok: false, reason: "uncertain", status: 503 };
        }
        return { ok: true, runtimeCleared: true };
      },
    });

    await vi.advanceTimersByTimeAsync(1_100);
    expect(attemptsB).toBe(1);

    sockB.close(1006, "dropped during 5xx backoff");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(attemptsB).toBe(1);

    acB.abort();
    await runB;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("R6-P2-2: markdown splitter evaluates closing fences only on complete original lines and prevents pseudo-closing prefixes on tilde and backtick edge cases", () => {
    const tildeRepro = `~~~ts\n~~~${" ".repeat(1991)}x\n~~~`;
    const backtickRepro = `\`\`\`ts\n\`\`\`${" ".repeat(1991)}x\n\`\`\``;

    const tildeChunks = splitDiscordText(tildeRepro, DISCORD_MAX_TEXT_CHARS);
    assertStrictDiscordMarkdownChunks(tildeChunks);
    expect(tildeChunks.length).toBeGreaterThanOrEqual(2);
    expect(tildeChunks.join("\n")).toContain("x");
    expect(tildeChunks).not.toContain("~~~ts\n~~~");
    expect(tildeChunks).not.toContain("x\n~~~");

    const backtickChunks = splitDiscordText(
      backtickRepro,
      DISCORD_MAX_TEXT_CHARS,
    );
    assertStrictDiscordMarkdownChunks(backtickChunks);
    expect(backtickChunks.length).toBeGreaterThanOrEqual(2);
    expect(backtickChunks.join("\n")).toContain("x");
    expect(backtickChunks).not.toContain("```ts\n```");
    expect(backtickChunks).not.toContain("x\n```");

    const adversarialCases = [
      `~~~ts\n   ~~~${" ".repeat(1988)}x\n~~~`,
      `\`\`\`ts\n   \`\`\`${" ".repeat(1988)}x\n\`\`\``,
      `~~~~ts\n~~~~${" ".repeat(1989)}x\n~~~~`,
      `~~~ts\n${"~".repeat(2500)}x\n~~~`,
      `\`\`\`ts\n${"`".repeat(2500)}x\n\`\`\``,
      `~~~ts\n~~~${" ".repeat(3990)}x\n~~~`,
      `~~~ts\n~~~${" ".repeat(1986)}~~~\n~~~`,
      `~~~ts\nfirst line\n~~~${" ".repeat(1991)}x\n~~~`,
      `intro text\n~~~ts\n~~~${" ".repeat(1991)}x\n~~~`,
      `~~~ts\n~~~   https://example.com/${"b".repeat(1965)}\n~~~`,
    ];
    for (const input of adversarialCases) {
      const chunks = splitDiscordText(input, DISCORD_MAX_TEXT_CHARS);
      assertStrictDiscordMarkdownChunks(chunks);
    }
  });
});
