import { describe, expect, it } from "vitest";

import {
  DEFAULT_GATEWAY_PORT,
  resolveEffectiveGatewayPort,
  resolveGatewayEndpoints,
  resolveGatewayPort,
} from "./gateway-endpoints";

describe("gateway-endpoints", () => {
  it("resolves valid ports and falls back to 23333 on invalid values", () => {
    expect(resolveGatewayPort(24444)).toBe(24444);
    expect(resolveGatewayPort(0)).toBe(DEFAULT_GATEWAY_PORT);
    expect(resolveGatewayPort(-1)).toBe(DEFAULT_GATEWAY_PORT);
    expect(resolveGatewayPort(70000)).toBe(DEFAULT_GATEWAY_PORT);
    expect(resolveGatewayPort(Number.NaN)).toBe(DEFAULT_GATEWAY_PORT);
    expect(resolveGatewayPort(null)).toBe(DEFAULT_GATEWAY_PORT);
    expect(resolveGatewayPort(undefined)).toBe(DEFAULT_GATEWAY_PORT);
  });

  it("prefers valid boundPort over port when resolving effective port", () => {
    expect(resolveEffectiveGatewayPort({ boundPort: 24500, port: 23333 })).toBe(
      24500,
    );
    expect(resolveEffectiveGatewayPort({ boundPort: 0, port: 24501 })).toBe(
      24501,
    );
    expect(resolveEffectiveGatewayPort({ boundPort: null, port: null })).toBe(
      DEFAULT_GATEWAY_PORT,
    );
    expect(resolveEffectiveGatewayPort(null)).toBe(DEFAULT_GATEWAY_PORT);
  });

  it("derives all endpoints cleanly when endpoints is null or empty", () => {
    expect(
      resolveGatewayEndpoints({
        port: 24567,
        baseUrl: "",
        endpoints: null,
      }),
    ).toEqual({
      base: "http://127.0.0.1:24567/v1",
      models: "http://127.0.0.1:24567/v1/models",
      openaiChat: "http://127.0.0.1:24567/v1/chat/completions",
      openaiResponses: "http://127.0.0.1:24567/v1/responses",
      anthropicMessages: "http://127.0.0.1:24567/v1/messages",
      openaiEmbeddings: "http://127.0.0.1:24567/v1/embeddings",
      audioTranscriptions: "http://127.0.0.1:24567/v1/audio/transcriptions",
      audioSpeech: "http://127.0.0.1:24567/v1/audio/speech",
      imagesGenerations: "http://127.0.0.1:24567/v1/images/generations",
    });

    expect(
      resolveGatewayEndpoints({
        port: 23333,
        baseUrl: "  http://127.0.0.1:23333/v1///  ",
        endpoints: {
          base: "   ",
          openaiChat: "http://127.0.0.1:23333/custom/chat",
          imagesGenerations: "   ",
        },
      }),
    ).toEqual({
      base: "http://127.0.0.1:23333/v1",
      models: "http://127.0.0.1:23333/v1/models",
      openaiChat: "http://127.0.0.1:23333/custom/chat",
      openaiResponses: "http://127.0.0.1:23333/v1/responses",
      anthropicMessages: "http://127.0.0.1:23333/v1/messages",
      openaiEmbeddings: "http://127.0.0.1:23333/v1/embeddings",
      audioTranscriptions: "http://127.0.0.1:23333/v1/audio/transcriptions",
      audioSpeech: "http://127.0.0.1:23333/v1/audio/speech",
      imagesGenerations: "http://127.0.0.1:23333/v1/images/generations",
    });

    expect(
      resolveGatewayEndpoints({
        port: 23333,
        endpoints: {
          base: "http://127.0.0.1:23333/v1",
          imagesGenerations: "  http://127.0.0.1:23333/custom/images  ",
        },
      }).imagesGenerations,
    ).toBe("http://127.0.0.1:23333/custom/images");
  });
});
