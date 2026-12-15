import {
  HerdrViewerCredit,
  viewerFacts,
} from "@linger/service-kit/herdr-viewer";
import {
  decodeResizePayload,
  FrameKind,
  type HerdrCoreFrame,
  type HerdrCoreFramedSession,
} from "./protocol.js";

/** One browser socket may replace its core channel when switching modes. */
export class AttachViewer {
  readonly #credit = new HerdrViewerCredit();
  readonly #clientCredit: boolean;
  readonly #wantsGrid: boolean;
  #requestGrid = false;
  #sizeControl = false;
  #pending = 0;

  constructor(query: URLSearchParams) {
    this.#clientCredit = query.get("client_credit") === "true";
    this.#wantsGrid = query.get("size_control") === "true";
  }

  negotiate(features: unknown) {
    this.#requestGrid =
      this.#wantsGrid &&
      Array.isArray(features) &&
      features.includes("size_control");
  }

  get params() {
    return this.#requestGrid ? { size_control: true } : {};
  }

  attached(sizeControl?: boolean) {
    this.#sizeControl = this.#requestGrid && sizeControl === true;
    if (this.#clientCredit) this.#credit.reset(this.#credit.epoch + 1);
    this.#pending = 0;
  }

  get flags() {
    return {
      ...(this.#clientCredit ? { credit_epoch: this.#credit.epoch } : {}),
      ...(this.#requestGrid ? { size_control: this.#sizeControl } : {}),
    };
  }

  written(
    session: HerdrCoreFramedSession,
    frame: HerdrCoreFrame,
    writable: boolean,
  ) {
    const bytes = frame.payload.length;
    if (this.#clientCredit) this.#credit.outstanding += bytes;
    else if (writable) session.sendCredit(frame.channel, bytes);
    else this.#pending += bytes;
  }

  drain(session: HerdrCoreFramedSession, channel: number) {
    if (this.#pending) session.sendCredit(channel, this.#pending);
    this.#pending = 0;
  }

  grid({ kind, payload }: HerdrCoreFrame) {
    const grid = decodeResizePayload(payload);
    if (!grid?.cols || !grid.rows) return;
    if (this.#sizeControl) {
      if (kind !== FrameKind.SIZE_CONTROL || payload.length !== 5) return;
      return { type: "size_control", ...grid, leads: Boolean(payload[4]! & 1) };
    }
    if (kind === FrameKind.RESIZE) return { type: "resize", ...grid };
  }

  handle(
    message: Record<string, unknown>,
    session: HerdrCoreFramedSession | null,
    channel: number | null,
    observe: boolean,
  ) {
    const { type } = message;
    if (type === "credit") {
      if (session && channel !== null) {
        const bytes = this.#credit.acknowledge(message);
        if (bytes) session.sendCredit(channel, bytes);
      }
      return true;
    }
    if (
      type !== "facts" &&
      !(type === "resize" && this.#sizeControl && !observe)
    )
      return false;
    if (this.#sizeControl && session && channel !== null) {
      const facts = viewerFacts(
        type === "resize" ? { size: message } : message,
      );
      if (facts)
        session.sendFrame(
          channel,
          FrameKind.FACTS,
          Buffer.from(JSON.stringify(facts)),
        );
    }
    return true;
  }
}

export function channelCloseReason(payload: Buffer) {
  if (payload.length) {
    try {
      const close = JSON.parse(payload.toString("utf8"));
      if (close?.reason === "size_control_lost") return "size_control_lost";
    } catch {
      // An unknown payload is still a terminal close.
    }
  }
  return "terminal_closed";
}
