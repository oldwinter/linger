import { createJsonLogger } from "@linger/service-kit/node";

import type { DiscordWebSocketLike } from "../../src/channels/providers/discord/index.js";

export const VALID_DISCORD_TOKEN = [
  Buffer.from("123456789012345678", "utf8").toString("base64url"),
  "TestTs",
  "SyntheticDiscordTokenFixtureR6",
].join(".");
export const VALID_TELEGRAM_TOKEN = "123456789:AAH_synthetic_telegram_token_r6";
export const BOT_ID = "123456789012345678";
export const OWNER_ID = "222333444555666777";
export const DM_CHANNEL_ID = "888777666555444333";

export function silentLogger() {
  return createJsonLogger({
    service: "discord-round6-test",
    write: () => {},
  });
}

export function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

export class ControlledSocket implements DiscordWebSocketLike {
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose:
    | ((event: { readonly code?: number; readonly reason?: string }) => void)
    | null = null;
  readonly sent: Array<Record<string, unknown>> = [];

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(code = 1000, reason = ""): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }

  emit(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  bootReady(sessionId = "sess_r6"): void {
    this.onopen?.();
    this.emit({ op: 10, d: { heartbeat_interval: 60_000 } });
    this.emit({
      op: 0,
      s: 1,
      t: "READY",
      d: {
        session_id: sessionId,
        resume_gateway_url: "wss://gateway.discord.gg",
        user: { id: BOT_ID },
      },
    });
  }
}
