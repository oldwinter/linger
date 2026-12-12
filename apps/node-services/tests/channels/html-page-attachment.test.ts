import { createJsonLogger } from "@linger/service-kit/node";
import { describe, expect, it } from "vitest";

import type {
  AdapterRunContext,
  ChannelAdapter,
  ChannelProvider,
  OutboundChannelMedia,
  OutboundChannelMessage,
  SendOutcome,
  SendPreflight,
} from "../../src/channels/adapter.js";
import {
  extractHtmlPageAttachments,
  HTML_ATTACHMENT_MEDIA_TYPE,
  isCompleteHtmlDocument,
  sanitizeHtmlAttachmentFilename,
} from "../../src/channels/html-page-attachment.js";
import {
  deliverChannelEvent,
  type OutboundDeliveryContext,
  type OutboundRunnerState,
} from "../../src/channels/outbound-delivery.js";
import type {
  ChannelsTeamHubClient,
  InternalIMChannelOutboundEvent,
  InternalIMChannelStatusReport,
} from "../../src/channels/teamhub-client.js";

function silentLogger() {
  return createJsonLogger({ service: "test-html-attach", write: () => {} });
}

const textDecoder = new TextDecoder();

describe("html-page-attachment", () => {
  it("extracts a raw <!doctype html> document with sanitized <title> filename and preserves surrounding prose", () => {
    const html = [
      "<!DOCTYPE html>",
      '<html lang="en">',
      "<head><title>Q4 Revenue &amp; Margin — Café Report!</title></head>",
      "<body><h1>Summary</h1><p>All metrics are green.</p></body>",
      "</html>",
    ].join("\n");
    const rawMessage = `Here is the interactive dashboard:\n\n${html}\n\nLet me know if you want another slice.`;

    const result = extractHtmlPageAttachments(rawMessage);
    expect(result.extracted).toBe(true);
    expect(result.skippedCount).toBe(0);
    expect(result.text).toBe(
      "Here is the interactive dashboard:\n\nLet me know if you want another slice.",
    );
    expect(result.attachments).toHaveLength(1);
    expect(result.attachments[0]!.filename).toBe(
      "q4-revenue-margin-cafe-report.html",
    );
    expect(result.attachments[0]!.mediaType).toBe(HTML_ATTACHMENT_MEDIA_TYPE);
    expect(textDecoder.decode(result.attachments[0]!.bytes)).toBe(html);
  });

  it("extracts fenced ```html documents and emits a concise fallback notice when no surrounding text exists", () => {
    const html = "<html><body><h1>Standalone Page</h1></body></html>";
    const rawMessage = `\`\`\`html\n${html}\n\`\`\``;

    const result = extractHtmlPageAttachments(rawMessage);
    expect(result.extracted).toBe(true);
    expect(result.attachments).toHaveLength(1);
    expect(result.attachments[0]!.filename).toBe("page-1.html");
    expect(textDecoder.decode(result.attachments[0]!.bytes)).toBe(html);
    expect(result.text).toBe("Attached HTML page: page-1.html");
  });

  it("deduplicates duplicate titles and safely sanitizes non-ASCII or path-traversal titles", () => {
    const used = new Set<string>();
    expect(sanitizeHtmlAttachmentFilename("../../../etc/passwd", 1, used)).toBe(
      "etc-passwd.html",
    );
    expect(sanitizeHtmlAttachmentFilename("Daily Digest", 2, used)).toBe(
      "daily-digest.html",
    );
    expect(sanitizeHtmlAttachmentFilename("Daily Digest", 3, used)).toBe(
      "daily-digest-2.html",
    );
    expect(
      sanitizeHtmlAttachmentFilename("\u9879\u76ee\u5468\u62a5", 4, used),
    ).toBe("page-4.html");
    expect(sanitizeHtmlAttachmentFilename(undefined, 5, used)).toBe(
      "page-5.html",
    );
  });

  it("ignores ordinary inline HTML snippets, unclosed tags, inline backticks, and non-HTML code fences", () => {
    const samples = [
      "Use <b>hi</b> and <div>demo</div> for formatting.",
      "```html\n<div class='card'><h2>Preview</h2></div>\n```",
      "Wrap output in `<!doctype html><html><body>x</body></html>` tags.",
      "```ts\nconst page = '<!doctype html><html><body>demo</body></html>';\n```",
      "<html><body>Missing closing root tag",
      "<html-widget>custom element</html-widget>",
    ];
    for (const sample of samples) {
      const result = extractHtmlPageAttachments(sample);
      expect(result.extracted, sample).toBe(false);
      expect(result.attachments, sample).toEqual([]);
      expect(result.text, sample).toBe(sample);
    }
    expect(isCompleteHtmlDocument("<b>hi</b>")).toBe(false);
    expect(isCompleteHtmlDocument("<div>demo</div>")).toBe(false);
    expect(isCompleteHtmlDocument("<!doctype html><html></html>")).toBe(true);
  });

  it("does not swallow prose when a stray <html> mention precedes a real HTML document", () => {
    const doc =
      "<!doctype html><html><head><title>Metrics</title></head><body>OK</body></html>";
    const rawMessage = `The <html> element is the root tag.\n\n${doc}`;

    const result = extractHtmlPageAttachments(rawMessage);
    expect(result.extracted).toBe(true);
    expect(result.text).toBe("The <html> element is the root tag.");
    expect(result.attachments).toHaveLength(1);
    expect(result.attachments[0]!.filename).toBe("metrics.html");
    expect(textDecoder.decode(result.attachments[0]!.bytes)).toBe(doc);
  });

  it("respects maxBytesPerDocument and maxAttachments size caps", () => {
    const smallDoc =
      "<!doctype html><html><title>Small</title><body>ok</body></html>";
    const largeDoc = `<!doctype html><html><title>Huge</title><body>${"a".repeat(500)}</body></html>`;
    const message = `Intro:\n\n\`\`\`html\n${smallDoc}\n\`\`\`\n\n\`\`\`html\n${largeDoc}\n\`\`\``;

    const result = extractHtmlPageAttachments(message, {
      maxBytesPerDocument: 128,
    });
    expect(result.extracted).toBe(true);
    expect(result.attachments).toHaveLength(1);
    expect(result.attachments[0]!.filename).toBe("small.html");
    expect(result.skippedCount).toBe(1);
    expect(result.text).toContain("Intro:");
    expect(result.text).toContain(largeDoc);

    const capped = extractHtmlPageAttachments(
      `${smallDoc}\n\n${smallDoc}\n\n${smallDoc}`,
      { maxAttachments: 2 },
    );
    expect(capped.attachments).toHaveLength(2);
    expect(capped.attachments.map((item) => item.filename)).toEqual([
      "small.html",
      "small-2.html",
    ]);
    expect(capped.skippedCount).toBe(1);
  });
});

class MockMediaAdapter implements ChannelAdapter {
  readonly provider: ChannelProvider = "wechat";
  readonly capabilities = { maxTextChars: 3800, supportsTyping: false };
  readonly sentText: OutboundChannelMessage[] = [];
  readonly sentMedia: OutboundChannelMedia[] = [];
  sendMediaOutcome: SendOutcome = { ok: true };

  async start(_ctx: AdapterRunContext): Promise<void> {}

  async sendText(message: OutboundChannelMessage): Promise<SendOutcome> {
    this.sentText.push(message);
    return { ok: true };
  }

  async sendMedia(media: OutboundChannelMedia): Promise<SendOutcome> {
    this.sentMedia.push(media);
    return this.sendMediaOutcome;
  }
}

class TextOnlyAdapter implements ChannelAdapter {
  readonly provider: ChannelProvider = "wechat";
  readonly capabilities = { maxTextChars: 3800, supportsTyping: false };
  readonly sentText: OutboundChannelMessage[] = [];

  async start(_ctx: AdapterRunContext): Promise<void> {}
  canSend(): SendPreflight {
    return { ok: true };
  }
  async sendText(message: OutboundChannelMessage): Promise<SendOutcome> {
    this.sentText.push(message);
    return { ok: true };
  }
}

function makeDeliveryFixture(adapter: ChannelAdapter) {
  const reports: InternalIMChannelStatusReport[] = [];
  const teamHub: ChannelsTeamHubClient = {
    async listEnabledBindings() {
      return [];
    },
    async reportStatus(_bindingId, report) {
      reports.push(report);
      return true;
    },
    async ingestInbound() {
      return { ok: false, status: 500, retryable: false };
    },
    async checkDecisionOpen() {
      return "open";
    },
    async decideCard() {
      return "ok";
    },
    async listOutbound() {
      return {
        room_id: "room_1",
        another_me_actor_id: "act_am",
        human_actor_id: "act_human",
        latest_room_seq: 1,
        has_more: false,
        items: [],
      };
    },
  };
  const runner: OutboundRunnerState = {
    bindingId: "imc_1",
    adapter,
    roomId: "room_1",
    anotherMeActorId: "act_am",
    humanActorId: "act_human",
    outboundSeq: 0,
    pendingCard: undefined,
  };
  const ctx: OutboundDeliveryContext = {
    teamHub,
    logger: silentLogger(),
    setTypingBestEffort: () => {},
  };
  return { ctx, reports, runner };
}

function makeEvent(rawMessage: string): InternalIMChannelOutboundEvent {
  return {
    room_seq: 1,
    event_type: "message_created",
    message_id: "msg_1",
    author_actor_id: "act_am",
    author_kind: "agent",
    message_kind: "conversation",
    raw_message: rawMessage,
  };
}

describe("deliverChannelEvent HTML auto-attachment pipeline", () => {
  it("sends concise explanation via sendText and extracted HTML document via sendMedia", async () => {
    const adapter = new MockMediaAdapter();
    const { ctx, runner } = makeDeliveryFixture(adapter);
    const html =
      "<!doctype html><html><head><title>Weekly Ops</title></head><body><h1>All Green</h1></body></html>";

    const ok = await deliverChannelEvent(
      runner,
      makeEvent(`Here is your report:\n\n\`\`\`html\n${html}\n\`\`\``),
      ctx,
      "room_1",
    );

    expect(ok).toBe(true);
    expect(adapter.sentText.map((item) => item.text)).toEqual([
      "Here is your report:",
    ]);
    expect(adapter.sentMedia).toHaveLength(1);
    expect(adapter.sentMedia[0]!.filename).toBe("weekly-ops.html");
    expect(adapter.sentMedia[0]!.mediaType).toBe("text/html");
    expect(textDecoder.decode(adapter.sentMedia[0]!.bytes)).toBe(html);
  });

  it("falls back cleanly to text-only delivery when an adapter does not support sendMedia", async () => {
    const adapter = new TextOnlyAdapter();
    const { ctx, runner } = makeDeliveryFixture(adapter);
    const rawMessage =
      "Page:\n\n<!doctype html><html><head><title>Fallback</title></head><body>Hi</body></html>";

    const ok = await deliverChannelEvent(
      runner,
      makeEvent(rawMessage),
      ctx,
      "room_1",
    );

    expect(ok).toBe(true);
    expect(adapter.sentText).toHaveLength(1);
    expect(adapter.sentText[0]!.text).toContain("<!doctype html>");
  });

  it("sends a fallback text notice on non-fatal sendMedia failure and stops on fatal cooldown", async () => {
    const html =
      "<!doctype html><html><head><title>Metrics</title></head><body>42</body></html>";

    const nonFatalAdapter = new MockMediaAdapter();
    nonFatalAdapter.sendMediaOutcome = {
      ok: false,
      retryable: false,
      errorCode: "UPLOAD_REJECTED",
    };
    const nonFatal = makeDeliveryFixture(nonFatalAdapter);
    expect(
      await deliverChannelEvent(
        nonFatal.runner,
        makeEvent(html),
        nonFatal.ctx,
        "room_1",
      ),
    ).toBe(true);
    expect(nonFatalAdapter.sentText.map((item) => item.text)).toEqual([
      "Attached HTML page: metrics.html",
      "Open Linger to view HTML page: metrics.html",
    ]);

    const cooldownAdapter = new MockMediaAdapter();
    cooldownAdapter.sendMediaOutcome = {
      ok: false,
      retryable: false,
      errorCode: "WECHAT_SESSION_COOLDOWN",
      runtimeStatus: "cooldown",
      cooldownSec: 600,
    };
    const cooldown = makeDeliveryFixture(cooldownAdapter);
    expect(
      await deliverChannelEvent(
        cooldown.runner,
        makeEvent(html),
        cooldown.ctx,
        "room_1",
      ),
    ).toBe(false);
    expect(cooldownAdapter.sentText.map((item) => item.text)).toEqual([
      "Attached HTML page: metrics.html",
    ]);
    expect(
      cooldown.reports.some((report) => report.runtime_status === "cooldown"),
    ).toBe(true);
  });
});
