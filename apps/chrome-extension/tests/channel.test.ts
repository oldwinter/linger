import { describe, expect, it, vi } from "vitest";

import { WebSocketChannel } from "../src/channel.js";

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState = FakeWebSocket.OPEN;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onopen: (() => void) | null = null;
  readonly sent: string[] = [];
  closeCalls: Array<{ code?: number; reason?: string }> = [];
  throwOnClose = false;

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    if (this.throwOnClose) {
      throw new Error("socket close error");
    }
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }
}

describe("WebSocketChannel", () => {
  it("closes cleanly on primitive JSON, invalid fields, binary frames, and oversized payloads without throwing", async () => {
    vi.stubGlobal("WebSocket", FakeWebSocket);
    try {
      for (const payload of [
        "null",
        "123",
        "[]",
        JSON.stringify({ id: 1 }),
        JSON.stringify({ id: "bad", method: "chrome.tabs.create" }),
        JSON.stringify({ id: 1, method: "chrome.tabs.create", params: "nope" }),
        "x".repeat(32 * 1024 * 1024 + 16),
      ]) {
        const ws = new FakeWebSocket();
        const channel = new WebSocketChannel(ws as unknown as WebSocket);
        const onClose = vi.fn();
        const onCommand = vi.fn(async () => ({}));
        channel.onClose = onClose;
        channel.onCommand = onCommand;

        ws.onmessage?.({ data: payload });
        await Promise.resolve();

        expect(channel.closed).toBe(true);
        expect(onClose).toHaveBeenCalledOnce();
        expect(onCommand).not.toHaveBeenCalled();
        expect(ws.onmessage).toBeNull();
        expect(ws.onclose).toBeNull();
        expect(ws.onerror).toBeNull();
      }

      // Binary frame is also rejected cleanly.
      const binWs = new FakeWebSocket();
      const binChannel = new WebSocketChannel(binWs as unknown as WebSocket);
      binWs.onmessage?.({ data: new Uint8Array([1, 2, 3]) });
      expect(binChannel.closed).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("truncates close reasons to <= 123 UTF-8 bytes and still triggers onClose if ws.close throws", () => {
    vi.stubGlobal("WebSocket", FakeWebSocket);
    try {
      const ws = new FakeWebSocket();
      const channel = new WebSocketChannel(ws as unknown as WebSocket);
      const onClose = vi.fn();
      channel.onClose = onClose;

      // Multibyte reason exceeding RFC 6455 123-byte limit.
      const longReason = "Reason: " + "\u{1F512}".repeat(40);
      channel.close(longReason);
      expect(channel.closed).toBe(true);
      expect(onClose).toHaveBeenCalledOnce();
      const recordedReason = ws.closeCalls[0]?.reason ?? "";
      expect(
        new TextEncoder().encode(recordedReason).byteLength,
      ).toBeLessThanOrEqual(123);

      // Even if ws.close throws, local teardown and onClose still run.
      const failingWs = new FakeWebSocket();
      failingWs.throwOnClose = true;
      const failingChannel = new WebSocketChannel(
        failingWs as unknown as WebSocket,
      );
      const onFailClose = vi.fn();
      failingChannel.onClose = onFailClose;
      failingChannel.close("broken");
      expect(failingChannel.closed).toBe(true);
      expect(onFailClose).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("marks channels constructed from CLOSING or CLOSED sockets as closed and rejects open() if closed mid-handshake", async () => {
    class EarlyClosingWebSocket extends FakeWebSocket {
      constructor(_url?: string) {
        super();
        this.readyState = FakeWebSocket.CONNECTING;
        queueMicrotask(() => {
          this.readyState = FakeWebSocket.OPEN;
          this.onopen?.();
          // Simulate socket transitioning to CLOSED before open() resumes.
          this.readyState = FakeWebSocket.CLOSED;
          this.onclose?.();
        });
      }
    }

    vi.stubGlobal("WebSocket", EarlyClosingWebSocket);
    try {
      for (const state of [FakeWebSocket.CLOSING, FakeWebSocket.CLOSED]) {
        const ws = new FakeWebSocket();
        ws.readyState = state;
        const channel = new WebSocketChannel(ws as unknown as WebSocket);
        expect(channel.closed).toBe(true);
        expect(ws.onmessage).toBeNull();
        expect(ws.onclose).toBeNull();
        expect(ws.onerror).toBeNull();
      }

      await expect(
        WebSocketChannel.open("ws://127.0.0.1:41999/extension/early-close"),
      ).rejects.toThrow(/WebSocket closed before open/u);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
