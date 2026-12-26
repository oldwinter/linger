import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  buildCompanionLocalAsrRelayUrl,
  COMPANION_LOCAL_ASR_PATH,
  COMPANION_LOCAL_ASR_PREFIX,
  COMPANION_LOCAL_ASR_TRANSCRIPTIONS_SUFFIX,
  CompanionLocalAsrUnavailableError,
  handleCompanionLocalAsrRequest,
  resolveCompanionLocalAsrEnv,
  type CompanionLocalAsrRequest,
} from "../../src/voice/companion-asr-relay.js";
import { normalizeLoopbackAsrEndpointUrl } from "../../src/voice/voice-hardening-lingerx.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "linger-asr-relay-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

function silentLogger(sink?: string[]) {
  return createJsonLogger({
    service: "voice-test",
    write: (line) => {
      sink?.push(line);
    },
  });
}

function makeMultipartAsrRequest(
  options: {
    readonly url?: string;
    readonly method?: string;
    readonly token?: string;
    readonly bearerToken?: string;
    readonly wavBytes?: Buffer;
    readonly language?: string;
    readonly model?: string;
    readonly omitFile?: boolean;
  } = {},
): Request {
  const url =
    options.url ??
    (options.token !== undefined
      ? buildCompanionLocalAsrRelayUrl("http://127.0.0.1:4319", options.token)
      : `http://127.0.0.1:4319${COMPANION_LOCAL_ASR_PATH}`);
  const headers = new Headers();
  if (options.bearerToken) {
    headers.set("authorization", `Bearer ${options.bearerToken}`);
  }
  const method = options.method ?? "POST";
  if (method !== "POST") {
    return new Request(url, { method, headers });
  }
  const form = new FormData();
  if (!options.omitFile) {
    const wav = options.wavBytes ?? Buffer.from("RIFFxxxxWAVEfmt ", "ascii");
    form.append(
      "file",
      new Blob([new Uint8Array(wav)], { type: "audio/wav" }),
      "clip.wav",
    );
  }
  form.append("model", options.model ?? "default");
  if (options.language) {
    form.append("language", options.language);
  }
  form.append("response_format", "json");
  return new Request(url, { method: "POST", headers, body: form });
}

describe("companion-asr-relay", () => {
  it("resolves VOICE_LOCAL_ASR_URL to loopback relay, honors explicit loopback override, and rejects non-loopback overrides", () => {
    const relayEnv = resolveCompanionLocalAsrEnv({
      httpUrl: "http://127.0.0.1:4319",
      token: "cap-token-123",
      environment: {},
    });
    expect(relayEnv.VOICE_LOCAL_ASR_URL).toBe(
      "http://127.0.0.1:4319/internal/v1/voice-companion/local-asr/cap-token-123/v1/audio/transcriptions",
    );
    const parsed = new URL(relayEnv.VOICE_LOCAL_ASR_URL!);
    expect(parsed.search).toBe("");
    expect(parsed.hash).toBe("");
    expect(parsed.username).toBe("");

    // Preserves explicit loopback override.
    const explicit = resolveCompanionLocalAsrEnv({
      httpUrl: "http://127.0.0.1:4319",
      token: "cap-token-123",
      environment: { VOICE_LOCAL_ASR_URL: "http://127.0.0.1:19999" },
    });
    expect(explicit.VOICE_LOCAL_ASR_URL).toBe("http://127.0.0.1:19999/");

    // Rejects non-loopback override and falls back to safe relay URL.
    const nonLoopback = resolveCompanionLocalAsrEnv({
      httpUrl: "http://127.0.0.1:4319",
      token: "cap-token-123",
      environment: { VOICE_LOCAL_ASR_URL: "https://remote.example.com/asr" },
    });
    expect(nonLoopback.VOICE_LOCAL_ASR_URL).toBe(
      "http://127.0.0.1:4319/internal/v1/voice-companion/local-asr/cap-token-123/v1/audio/transcriptions",
    );
  });

  it("enforces token auth, method checks, multipart validation, and 503 unavailable semantics", async () => {
    const badPathToken = await handleCompanionLocalAsrRequest({
      request: makeMultipartAsrRequest({ token: "wrong-token" }),
      token: "secret-token",
      logger: silentLogger(),
    });
    expect(badPathToken.status).toBe(401);

    const missingBearer = await handleCompanionLocalAsrRequest({
      request: makeMultipartAsrRequest(),
      token: "secret-token",
      logger: silentLogger(),
    });
    expect(missingBearer.status).toBe(401);

    const unknownSubpath = await handleCompanionLocalAsrRequest({
      request: makeMultipartAsrRequest({
        url: "http://127.0.0.1:4319/internal/v1/voice-companion/local-asr/extra",
      }),
      token: "secret-token",
      logger: silentLogger(),
    });
    expect(unknownSubpath.status).toBe(404);

    const getRes = await handleCompanionLocalAsrRequest({
      request: makeMultipartAsrRequest({
        token: "secret-token",
        method: "GET",
      }),
      token: "secret-token",
      logger: silentLogger(),
    });
    expect(getRes.status).toBe(405);

    const missingFile = await handleCompanionLocalAsrRequest({
      request: makeMultipartAsrRequest({
        token: "secret-token",
        omitFile: true,
      }),
      token: "secret-token",
      logger: silentLogger(),
    });
    expect(missingFile.status).toBe(400);

    const noBackend = await handleCompanionLocalAsrRequest({
      request: makeMultipartAsrRequest({ token: "secret-token" }),
      token: "secret-token",
      environment: {},
      logger: silentLogger(),
    });
    expect(noBackend.status).toBe(503);
    expect(noBackend.headers.get("x-asr-error-code")).toBe(
      "local_asr_not_ready",
    );
  });

  it("relays multipart WAV through injected transcribe callback and maps unavailability errors", async () => {
    const wavBytes = Buffer.from("RIFF0000WAVEfmt ", "ascii");
    const transcribe = vi.fn(async (req: CompanionLocalAsrRequest) => {
      expect(Buffer.from(req.audioWavBase64, "base64").equals(wavBytes)).toBe(
        true,
      );
      expect(req.language).toBe("en");
      expect(req.modelId).toBe("sensevoice-small");
      return { text: "Pause the briefing", language: "en" };
    });

    const okRes = await handleCompanionLocalAsrRequest({
      request: makeMultipartAsrRequest({
        token: "cap-secret",
        wavBytes,
        language: "en",
        model: "sensevoice-small",
      }),
      token: "cap-secret",
      transcribe: () => transcribe,
      logger: silentLogger(),
    });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("cache-control")).toBe("no-store");
    expect(await okRes.json()).toEqual({
      text: "Pause the briefing",
      language: "en",
    });

    const unavailRes = await handleCompanionLocalAsrRequest({
      request: makeMultipartAsrRequest({ bearerToken: "cap-secret" }),
      token: "cap-secret",
      transcribe: () => async () => {
        throw new CompanionLocalAsrUnavailableError("No ASR model loaded");
      },
      logger: silentLogger(),
    });
    expect(unavailRes.status).toBe(503);
    expect(unavailRes.headers.get("x-asr-error-code")).toBe(
      "local_asr_not_ready",
    );
  });

  it("forwards multipart WAV to reconciled local_asr_url or discovered local speech sidecar with Bearer auth without leaking keys", async () => {
    const stateDir = await makeTempDir();
    const speechDir = path.join(stateDir, "local-models", "speech");
    await fs.mkdir(speechDir, { recursive: true });
    const sidecarApiKey = "sidecar-speech-secret-key-999";
    const keyFile = path.join(speechDir, "api-key");
    await fs.writeFile(keyFile, `${sidecarApiKey}\n`, { mode: 0o600 });

    let receivedPath = "";
    let receivedAuth: string | undefined;
    let receivedCacheStore: string | string[] | undefined;
    const mockAsrServer = http.createServer((req, res) => {
      receivedPath = req.url ?? "";
      receivedAuth = req.headers.authorization;
      receivedCacheStore = req.headers["x-omlx-cache-store"];
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            text: "Jump to the next chapter",
            language: "en",
          }),
        );
      });
    });
    await new Promise<void>((resolve) => {
      mockAsrServer.listen(0, "127.0.0.1", resolve);
    });
    const addr = mockAsrServer.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Mock ASR server did not bind");
    }

    await fs.writeFile(
      path.join(speechDir, "runtime.json"),
      JSON.stringify({
        running: true,
        state: "loaded",
        base_url: `http://127.0.0.1:${String(addr.port)}`,
        key_file: keyFile,
      }),
      "utf8",
    );

    const logs: string[] = [];
    try {
      const response = await handleCompanionLocalAsrRequest({
        request: makeMultipartAsrRequest({
          token: "relay-cap-token",
          language: "en",
        }),
        token: "relay-cap-token",
        environment: { LINGER_COMPUTER_STATE_DIR: stateDir },
        logger: silentLogger(logs),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        text: "Jump to the next chapter",
        language: "en",
      });
      expect(receivedPath).toBe("/v1/audio/transcriptions");
      expect(receivedAuth).toBe(`Bearer ${sidecarApiKey}`);
      expect(receivedCacheStore).toBe("off");
      expect(logs.join("\n")).not.toContain(sidecarApiKey);
      expect(logs.join("\n")).not.toContain("relay-cap-token");
    } finally {
      mockAsrServer.closeAllConnections?.();
      await new Promise<void>((resolve) =>
        mockAsrServer.close(() => resolve()),
      );
    }
  });

  it("blocks double-slash, percent-encoded, and raw self-recursion bypasses in ASR loopback guards (#2522)", () => {
    expect(
      normalizeLoopbackAsrEndpointUrl(
        "http://127.0.0.1:48210//internal/v1/voice-companion/local-asr/tok/v1/audio/transcriptions",
        COMPANION_LOCAL_ASR_PREFIX,
        COMPANION_LOCAL_ASR_TRANSCRIPTIONS_SUFFIX,
      ),
    ).toBeNull();
    expect(
      normalizeLoopbackAsrEndpointUrl(
        "http://127.0.0.1:48210/%69nternal/v1/voice-companion/local-asr/tok/v1/audio/transcriptions",
        COMPANION_LOCAL_ASR_PREFIX,
        COMPANION_LOCAL_ASR_TRANSCRIPTIONS_SUFFIX,
      ),
    ).toBeNull();

    for (const selfLoopUrl of [
      "http://127.0.0.1:48210/internal/v1/voice-companion/local-asr/tok-old/v1/audio/transcriptions",
      "http://127.0.0.1:48210//internal/v1/voice-companion/local-asr/tok-old/v1/audio/transcriptions",
      "http://127.0.0.1:48210/%69nternal/v1/voice-companion/local-asr/tok-old/v1/audio/transcriptions",
    ]) {
      expect(
        resolveCompanionLocalAsrEnv({
          httpUrl: "http://127.0.0.1:48210",
          token: "tok-new",
          environment: { VOICE_LOCAL_ASR_URL: selfLoopUrl },
        }),
      ).toEqual({
        VOICE_LOCAL_ASR_URL:
          "http://127.0.0.1:48210/internal/v1/voice-companion/local-asr/tok-new/v1/audio/transcriptions",
      });
    }
  });
});
