import type { AdapterRunContext } from "../../adapter.js";
import type { DingTalkMessage, DingTalkStreamFrame } from "./protocol.js";

export interface DeferredDingTalkCardCallback {
  readonly key: string;
  readonly message: DingTalkMessage;
  readonly frame: DingTalkStreamFrame;
  readonly ctx: AdapterRunContext;
  readonly attempt: number;
  readonly controller: AbortController;
}

export const MAX_DEFERRED_DINGTALK_CARD_ATTEMPTS = 4;
export const MAX_DEFERRED_DINGTALK_CARD_CALLBACKS = 64;

export class DingTalkDeferredCardQueue {
  readonly #items = new Map<string, DeferredDingTalkCardCallback>();
  readonly #isBlocked: () => boolean;
  readonly #sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly #replay: (
    message: DingTalkMessage,
    frame: DingTalkStreamFrame,
    ctx: AdapterRunContext,
    attempt: number,
  ) => void;

  constructor(options: {
    readonly isBlocked: () => boolean;
    readonly sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
    readonly replay: (
      message: DingTalkMessage,
      frame: DingTalkStreamFrame,
      ctx: AdapterRunContext,
      attempt: number,
    ) => void;
  }) {
    this.#isBlocked = options.isBlocked;
    this.#sleepImpl = options.sleepImpl;
    this.#replay = options.replay;
  }

  clear(): void {
    for (const item of this.#items.values()) item.controller.abort();
    this.#items.clear();
  }

  enqueue(item: Omit<DeferredDingTalkCardCallback, "controller">): void {
    if (
      item.attempt >= MAX_DEFERRED_DINGTALK_CARD_ATTEMPTS ||
      item.ctx.signal.aborted ||
      this.#isBlocked() ||
      this.#items.has(item.key)
    )
      return;
    if (this.#items.size >= MAX_DEFERRED_DINGTALK_CARD_CALLBACKS) {
      const oldest = this.#items.values().next().value;
      if (oldest) {
        oldest.controller.abort();
        this.#items.delete(oldest.key);
      }
    }
    const controller = new AbortController();
    const queued: DeferredDingTalkCardCallback = { ...item, controller };
    this.#items.set(item.key, queued);
    const signal = AbortSignal.any([item.ctx.signal, controller.signal]);
    void this.#sleepImpl(Math.min(5_000, 100 * 2 ** item.attempt), signal)
      .then(() => {
        if (this.#items.get(item.key) !== queued) return;
        this.#items.delete(item.key);
        if (!signal.aborted && !this.#isBlocked())
          this.#replay(
            queued.message,
            queued.frame,
            queued.ctx,
            queued.attempt,
          );
      })
      .catch(() => {
        if (this.#items.get(item.key) === queued) this.#items.delete(item.key);
      });
  }

  drain(): void {
    for (const item of [...this.#items.values()]) {
      if (item.ctx.signal.aborted) {
        item.controller.abort();
        this.#items.delete(item.key);
        continue;
      }
      item.controller.abort();
      this.#items.delete(item.key);
      this.#replay(item.message, item.frame, item.ctx, item.attempt);
    }
  }
}
