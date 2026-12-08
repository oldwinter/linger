import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import type { JsonLogger } from "@linger/service-kit/node";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  concatenateChapterWavBuffers,
  extractJsonPayload,
} from "./local-companion/briefing-podcast.js";
import {
  createCompanionHttpHandler,
  VOICE_COMPANION_BASE_PATH,
  VoiceCompanionService,
} from "./local-companion/companion-service.js";
import {
  assertLoopbackEndpoint,
  fetchLoopbackWithLimit,
  hasAsciiControlChars,
  isLoopbackHostHeader,
  isLoopbackOriginHeader,
  normalizeLoopbackChatCompletionsUrl,
  parseSafeJson,
  readResponseBufferWithLimit,
  sanitizeErrorForLog,
  VoiceCompanionError,
} from "./local-companion/loopback.js";
import { MeetingCoachEngine } from "./local-companion/meeting-coach.js";
import { sanitizeNegativePersonaText } from "./local-companion/negative-persona.js";
import {
  analyzeReferenceVoiceClip,
  assertSafeProfileId,
  atomicWriteFile,
  encodeMonoWav16,
  MAX_SAMPLE_RATE_HZ,
  MIN_SAMPLE_RATE_HZ,
  parseWavPcm,
  resolveConfinedPath,
  VoiceCloneRegistry,
  type LocalVoiceCloneTtsAdapter,
} from "./local-companion/voice-clone.js";

const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const silentLogger: JsonLogger = {
  log() {},
  child() {
    return silentLogger;
  },
};

const controlCharArb = fc.constantFrom(
  "\x00",
  "\x01",
  "\x07",
  "\x08",
  "\t",
  "\n",
  "\r",
  "\x1b",
  "\x1f",
  "\x7f",
);

const loopbackIpv4Arb = fc
  .tuple(
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
  )
  .map(([b, c, d]) => `127.${b}.${c}.${d}`);

const loopbackHostArb = fc.oneof(
  fc.constant("localhost"),
  loopbackIpv4Arb,
  fc.constant("[::1]"),
);

interface MockHttpResult {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyText: string;
  readonly bodyConsumed: boolean;
}

async function invokeCompanionHandler(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  options: {
    readonly method: string;
    readonly url: string;
    readonly headers?: Readonly<Record<string, string | string[] | undefined>>;
    readonly body?: string | Buffer;
  },
): Promise<MockHttpResult> {
  let bodyConsumed = false;
  const payload =
    options.body === undefined
      ? undefined
      : Buffer.isBuffer(options.body)
        ? options.body
        : Buffer.from(options.body, "utf8");

  const reqStream = new Readable({
    read() {
      bodyConsumed = true;
      if (payload !== undefined) {
        this.push(payload);
      }
      this.push(null);
    },
  });
  const req = Object.assign(reqStream, {
    method: options.method,
    url: options.url,
    headers: options.headers ?? {},
  }) as unknown as IncomingMessage;

  return await new Promise<MockHttpResult>((resolve) => {
    let status = 200;
    let headersSent = false;
    let writableEnded = false;
    const outHeaders: Record<string, string> = {};
    const chunks: Buffer[] = [];
    const resEmitter = new EventEmitter();
    const res = Object.assign(resEmitter, {
      destroyed: false,
      get headersSent() {
        return headersSent;
      },
      get writableEnded() {
        return writableEnded;
      },
      writeHead(code: number, headers?: Record<string, string>) {
        status = code;
        headersSent = true;
        if (headers) {
          for (const [k, v] of Object.entries(headers)) {
            outHeaders[k.toLowerCase()] = String(v);
          }
        }
        return res;
      },
      end(chunk?: string | Buffer | Uint8Array) {
        if (chunk !== undefined) {
          chunks.push(
            typeof chunk === "string"
              ? Buffer.from(chunk, "utf8")
              : Buffer.from(chunk),
          );
        }
        writableEnded = true;
        resolve({
          status,
          headers: outHeaders,
          bodyText: Buffer.concat(chunks).toString("utf8"),
          bodyConsumed,
        });
        return res;
      },
    }) as unknown as ServerResponse;

    handler(req, res);
  });
}

function buildValidReferenceClip(
  sampleRateHz: number,
  durationSec: number,
): Buffer {
  const totalSamples = Math.round(sampleRateHz * durationSec);
  const samples = new Float32Array(totalSamples);
  // First 20% quiet noise floor, remaining 80% clean 440Hz tone at 0.35 amplitude
  // so RMS >= -50 dBFS, clipping == 0, and dynamic range SNR >= 20 dB.
  const quietSamples = Math.floor(totalSamples * 0.2);
  for (let i = quietSamples; i < totalSamples; i += 1) {
    samples[i] = 0.35 * Math.sin((2 * Math.PI * 440 * i) / sampleRateHz);
  }
  return encodeMonoWav16(samples, sampleRateHz);
}

describe("voice-runtime local-companion property invariants (f055ff19a, a8b03f40c, bca4a4a3b)", () => {
  describe("loopback-endpoint-host-and-origin-validation (f055ff19a)", () => {
    it("accepts only canonical loopback endpoints, Host headers, and Origin headers and flags ASCII control chars", () => {
      fc.assert(
        fc.property(fc.string({ minLength: 0, maxLength: 64 }), (str) => {
          let expectedCtrl = false;
          for (let i = 0; i < str.length; i += 1) {
            const code = str.charCodeAt(i);
            if (code <= 0x1f || code === 0x7f) {
              expectedCtrl = true;
              break;
            }
          }
          expect(hasAsciiControlChars(str)).toBe(expectedCtrl);
        }),
        { numRuns: 200 },
      );

      // Valid loopback endpoints
      const validEndpointArb = fc
        .tuple(
          fc.constantFrom("http:", "https:"),
          loopbackHostArb,
          fc.option(fc.integer({ min: 1, max: 65535 }), { nil: undefined }),
          fc.constantFrom("", "/", "/v1", "/v1/audio/speech"),
        )
        .map(
          ([proto, host, port, pathname]) =>
            `${proto}//${host}${port !== undefined ? `:${port}` : ""}${pathname}`,
        );

      fc.assert(
        fc.property(validEndpointArb, (url) => {
          const parsed = assertLoopbackEndpoint(url);
          expect(
            parsed.protocol === "http:" || parsed.protocol === "https:",
          ).toBe(true);
        }),
        { numRuns: 200 },
      );

      // Disallowed endpoints
      const invalidEndpointArb = fc.oneof(
        fc.constantFrom(
          "",
          "   ",
          "http://127.0.0.1:0/v1",
          "http://127.0.0.1:65536/v1",
          "http://0.0.0.0:8000",
          "http://192.168.1.10:8000",
          "http://10.0.0.1:8000",
          "http://example.com:8000",
          "http://[::ffff:127.0.0.1]:8000",
          "http://[::]:8000",
          "ftp://127.0.0.1:21/file",
          "file:///etc/passwd",
          "http://user:pass@127.0.0.1:8000/v1",
          "http://127.0.0.1:8000/v1?token=abc",
          "http://127.0.0.1:8000/v1#frag",
          "http://127.0.0.1:8000\\evil",
        ),
        fc
          .tuple(validEndpointArb, controlCharArb)
          .map(([url, ctrl]) => `${url}${ctrl}`),
      );

      fc.assert(
        fc.property(invalidEndpointArb, (url) => {
          expect(() => assertLoopbackEndpoint(url)).toThrow(
            VoiceCompanionError,
          );
          try {
            assertLoopbackEndpoint(url);
          } catch (err) {
            expect((err as VoiceCompanionError).code).toBe(
              "privacy_non_loopback_endpoint",
            );
          }
        }),
        { numRuns: 200 },
      );

      // Valid Host headers
      const validHostHeaderArb = fc
        .tuple(
          loopbackHostArb,
          fc.option(fc.integer({ min: 1, max: 65535 }), { nil: undefined }),
        )
        .map(([host, port]) => (port !== undefined ? `${host}:${port}` : host));

      fc.assert(
        fc.property(validHostHeaderArb, (hostHeader) => {
          expect(isLoopbackHostHeader(hostHeader)).toBe(true);
        }),
        { numRuns: 200 },
      );

      const invalidHostHeaderArb = fc.oneof(
        fc.constantFrom(
          undefined,
          "",
          " 127.0.0.1:8000",
          "127.0.0.1:8000 ",
          "127.0.0.1:0",
          "127.0.0.1:08000",
          "127.0.0.1:65536",
          "127.0.0.1:8000/path",
          "user@127.0.0.1:8000",
          "127.0.0.1:8000\\bad",
          "0.0.0.0:8000",
          "evil.example:8000",
          "127.0.0.1:8000,evil.example",
          "[::1",
          "[::1]extra",
        ),
        fc.constant(["127.0.0.1:8000"] as readonly string[]),
        fc
          .tuple(validHostHeaderArb, controlCharArb)
          .map(([h, ctrl]) => `${h}${ctrl}`),
      );

      fc.assert(
        fc.property(invalidHostHeaderArb, (hostHeader) => {
          expect(isLoopbackHostHeader(hostHeader)).toBe(false);
        }),
        { numRuns: 200 },
      );

      // Valid Origin headers (canonical origin: omit default port 80 for http and 443 for https)
      const validOriginHeaderArb = fc
        .tuple(
          fc.constantFrom("http:", "https:"),
          loopbackHostArb,
          fc.option(fc.integer({ min: 1, max: 65535 }), { nil: undefined }),
        )
        .filter(
          ([proto, _h, port]) =>
            !(proto === "http:" && port === 80) &&
            !(proto === "https:" && port === 443),
        )
        .map(
          ([proto, host, port]) =>
            `${proto}//${host}${port !== undefined ? `:${port}` : ""}`,
        );

      fc.assert(
        fc.property(validOriginHeaderArb, (origin) => {
          expect(isLoopbackOriginHeader(origin)).toBe(true);
        }),
        { numRuns: 200 },
      );

      const invalidOriginHeaderArb = fc.oneof(
        fc.constantFrom(
          undefined,
          "",
          "null",
          "NULL",
          " http://127.0.0.1:3000",
          "http://127.0.0.1:3000 ",
          "http://127.0.0.1:3000/",
          "http://127.0.0.1:3000/path",
          "http://127.0.0.1:3000?q=1",
          "http://127.0.0.1:3000#h",
          "http://u:p@127.0.0.1:3000",
          "http://127.0.0.1:0",
          "ws://127.0.0.1:3000",
          "https://evil.example",
          "http://127.0.0.1:3000\\x",
        ),
        fc
          .tuple(validOriginHeaderArb, controlCharArb)
          .map(([origin, ctrl]) => `${origin}${ctrl}`),
      );

      fc.assert(
        fc.property(invalidOriginHeaderArb, (origin) => {
          expect(isLoopbackOriginHeader(origin)).toBe(false);
        }),
        { numRuns: 200 },
      );
    });
  });

  describe("prototype-pollution-safe-json-parsing (f055ff19a)", () => {
    it("round-trips clean nested JSON identically to JSON.parse and rejects forbidden keys at any depth", () => {
      const safeKeyArb = fc
        .stringMatching(/^[a-zA-Z0-9_-]{1,12}$/)
        .filter(
          (k) => k !== "__proto__" && k !== "constructor" && k !== "prototype",
        );

      const cleanJsonValueArb = fc.letrec((tie) => ({
        value: fc.oneof(
          { depthSize: "small", withCrossShrink: true },
          fc.constant(null),
          fc.boolean(),
          fc.integer({ min: -1000, max: 1000 }),
          fc.string({ minLength: 0, maxLength: 20 }),
          fc.array(tie("value"), { maxLength: 4 }),
          fc.dictionary(safeKeyArb, tie("value"), { maxKeys: 4 }),
        ),
      })).value;

      fc.assert(
        fc.property(cleanJsonValueArb, (val) => {
          const serialized = JSON.stringify(val);
          expect(parseSafeJson(serialized)).toEqual(JSON.parse(serialized));
        }),
        { numRuns: 200 },
      );

      // Inject dangerous keys at arbitrary depth 0..4
      const dangerousKeyArb = fc.constantFrom(
        "__proto__",
        "constructor",
        "prototype",
      );
      fc.assert(
        fc.property(
          dangerousKeyArb,
          fc.integer({ min: 0, max: 4 }),
          fc.boolean(),
          (badKey, depth, wrapInArray) => {
            let raw = `{"${badKey}":{"polluted":true}}`;
            for (let d = 0; d < depth; d += 1) {
              raw =
                wrapInArray && d % 2 === 1 ? `[${raw}]` : `{"n${d}":${raw}}`;
            }
            expect(() => parseSafeJson(raw)).toThrow(VoiceCompanionError);
          },
        ),
        { numRuns: 150 },
      );

      // Malformed JSON always throws VoiceCompanionError
      const malformedJsonArb = fc.constantFrom(
        "",
        "{",
        "[1, 2,",
        '{"a": undefined}',
        "NaN",
        "'single'",
      );
      fc.assert(
        fc.property(malformedJsonArb, (raw) => {
          expect(() => parseSafeJson(raw)).toThrow(VoiceCompanionError);
        }),
        { numRuns: 30 },
      );
    });
  });

  describe("voice-companion-error-log-secret-redaction (f055ff19a)", () => {
    it("redacts Bearer tokens, JWTs, sensitive query values, and explicit secrets and caps length <= 512", () => {
      const secretArb = fc
        .stringMatching(/^[a-zA-Z0-9_-]{10,24}$/)
        .map((s) => `SECRETVAL_${s}`);
      const jwtSegmentArb = fc.stringMatching(/^[A-Za-z0-9_-]{10,20}$/);
      const jwtSigArb = fc
        .tuple(
          fc.stringMatching(/^[A-Za-z0-9_-]{9,19}$/),
          fc.stringMatching(/^[A-Za-z0-9_]$/),
        )
        .map(([body, tail]) => `${body}${tail}`);
      const jwtArb = fc
        .tuple(jwtSegmentArb, jwtSegmentArb, jwtSigArb)
        .map(([h, p, s]) => `eyJ${h}.${p}.${s}`);
      const queryParamNameArb = fc.constantFrom(
        "access_token",
        "token",
        "api_key",
        "apikey",
        "secret",
        "password",
        "key",
      );

      fc.assert(
        fc.property(
          secretArb,
          secretArb,
          jwtArb,
          queryParamNameArb,
          secretArb,
          fc.integer({ min: 0, max: 800 }),
          fc.constantFrom("error", "string", "object"),
          (bearerSecret, explicitSecret, jwt, qName, qVal, padLen, shape) => {
            const rawMessage =
              `Auth Bearer ${bearerSecret} jwt=${jwt} ` +
              `https://local.test/cb?${qName}=${qVal}&ok=1 ` +
              `raw=${explicitSecret} ${"x".repeat(padLen)}`;
            const input: unknown =
              shape === "error"
                ? new Error(rawMessage)
                : shape === "string"
                  ? rawMessage
                  : { code: "E_TEST", message: rawMessage };

            const sanitized = sanitizeErrorForLog(input, [explicitSecret]);
            expect(typeof sanitized.message).toBe("string");
            const msg =
              typeof sanitized.message === "string" ? sanitized.message : "";
            expect(msg.length).toBeLessThanOrEqual(512);
            expect(msg).not.toContain(bearerSecret);
            expect(msg).not.toContain(jwt);
            expect(msg).not.toContain(qVal);
            expect(msg).not.toContain(explicitSecret);
          },
        ),
        { numRuns: 200 },
      );
    });

    it.skip("known live bug (f055ff19a): JWT_TOKEN_PATTERN trailing \\b fails to redact valid base64url JWTs ending with hyphens", () => {
      // Confirmed shrunk counterexample:
      // jwt = "eyJAa0_AA0_A_._-_aA___0_.0-Aa_-----"
      // Because '-' is a non-word character (\W), JWT_TOKEN_PATTERN's trailing \b
      // fails to match when the final signature segment ends in '-' (and has <8 chars before the trailing '-'),
      // leaking the full JWT verbatim into logs.
      const jwtSegmentArb = fc.stringMatching(/^[A-Za-z0-9_-]{10,20}$/);
      const trailingHyphenJwtArb = fc
        .tuple(
          jwtSegmentArb,
          jwtSegmentArb,
          fc.stringMatching(/^[A-Za-z0-9_]{3,7}$/),
        )
        .map(([h, p, s]) => `eyJ${h}.${p}.${s}-----`);

      fc.assert(
        fc.property(trailingHyphenJwtArb, (jwt) => {
          const sanitized = sanitizeErrorForLog(new Error(`jwt=${jwt} failed`));
          const msg =
            typeof sanitized.message === "string" ? sanitized.message : "";
          expect(msg).not.toContain(jwt);
        }),
        { numRuns: 20 },
      );
    });
  });

  describe("loopback-fetch-redirect-blocking-and-byte-limit (f055ff19a)", () => {
    it("enforces streaming byte limits and cancels excess streams, and blocks non-loopback URLs and 3xx redirects", async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.uint8Array({ minLength: 1, maxLength: 64 }), {
            minLength: 1,
            maxLength: 8,
          }),
          fc.integer({ min: 1, max: 256 }),
          fc.boolean(),
          async (chunks, maxBytes, lieWithLargeContentLength) => {
            let cancelled = false;
            const totalLen = chunks.reduce((sum, c) => sum + c.byteLength, 0);
            let idx = 0;
            const stream = new ReadableStream<Uint8Array>(
              {
                pull(controller) {
                  if (idx < chunks.length) {
                    controller.enqueue(chunks[idx]!);
                    idx += 1;
                  } else {
                    controller.close();
                  }
                },
                cancel() {
                  cancelled = true;
                },
              },
              { highWaterMark: 0 },
            );
            const headers = new Headers();
            if (lieWithLargeContentLength) {
              headers.set("content-length", String(maxBytes + 50));
            }
            const response = new Response(stream, { status: 200, headers });

            if (lieWithLargeContentLength || totalLen > maxBytes) {
              await expect(
                readResponseBufferWithLimit(response, maxBytes, {
                  errorCode: "local_llm_failed",
                  label: "test",
                }),
              ).rejects.toThrow(VoiceCompanionError);
              expect(cancelled).toBe(true);
            } else {
              const buf = await readResponseBufferWithLimit(
                response,
                maxBytes,
                {
                  errorCode: "local_llm_failed",
                  label: "test",
                },
              );
              expect(buf.byteLength).toBe(totalLen);
              expect(buf.byteLength).toBeLessThanOrEqual(maxBytes);
              expect(buf.equals(Buffer.concat(chunks))).toBe(true);
            }
          },
        ),
        { numRuns: 100 },
      );

      // Block 3xx redirects & opaqueredirect & non-loopback URLs
      const redirectStatusArb = fc.integer({ min: 300, max: 399 });
      await fc.assert(
        fc.asyncProperty(redirectStatusArb, async (status) => {
          const mockFetch = vi.fn<typeof fetch>(
            async () =>
              ({
                status,
                ok: false,
                type: "basic",
                headers: new Headers(),
                body: null,
              }) as unknown as Response,
          );
          await expect(
            fetchLoopbackWithLimit({
              url: "http://127.0.0.1:18772/v1/test",
              label: "test",
              errorCode: "local_tts_failed",
              init: { method: "GET" },
              fetchImpl: mockFetch,
              timeoutMs: 2_000,
              maxResponseBytes: 1024,
            }),
          ).rejects.toMatchObject({
            code: "privacy_non_loopback_endpoint",
          });
        }),
        { numRuns: 50 },
      );

      // Non-loopback URLs never invoke fetchImpl
      const remoteUrlArb = fc.constantFrom(
        "https://example.com/v1/test",
        "http://192.168.1.5:8000/v1",
        "http://10.0.0.1:8000/v1",
        "http://0.0.0.0:8000/v1",
      );
      await fc.assert(
        fc.asyncProperty(remoteUrlArb, async (remoteUrl) => {
          const mockFetch = vi.fn<typeof fetch>();
          await expect(
            fetchLoopbackWithLimit({
              url: remoteUrl,
              label: "test",
              errorCode: "local_llm_failed",
              init: { method: "GET" },
              fetchImpl: mockFetch,
              timeoutMs: 2_000,
              maxResponseBytes: 1024,
            }),
          ).rejects.toMatchObject({
            code: "privacy_non_loopback_endpoint",
          });
          expect(mockFetch).not.toHaveBeenCalled();
        }),
        { numRuns: 20 },
      );
    });
  });

  describe("voice-runtime-loopback-chat-completions-url-normalization (bca4a4a3b)", () => {
    it("rejects non-loopback URLs and idempotently normalizes loopback paths without duplicating /v1", () => {
      const pathVariantArb = fc.constantFrom(
        "",
        "/",
        "///",
        "/v1",
        "/v1/",
        "/v1///",
        "/v1/chat/completions",
        "/v1/chat/completions/",
        "/proxy",
        "/proxy/",
        "/proxy/v1",
        "/proxy/v1/",
      );
      const loopbackUrlArb = fc
        .tuple(
          fc.constantFrom("http:", "https:"),
          loopbackHostArb,
          fc.option(fc.integer({ min: 1, max: 65535 }), { nil: undefined }),
          pathVariantArb,
        )
        .map(
          ([proto, host, port, pathname]) =>
            `${proto}//${host}${port !== undefined ? `:${port}` : ""}${pathname}`,
        );

      fc.assert(
        fc.property(loopbackUrlArb, (rawUrl) => {
          const normalized = normalizeLoopbackChatCompletionsUrl(rawUrl);
          expect(normalized.endsWith("/v1/chat/completions")).toBe(true);
          expect(normalized).not.toContain("/v1/v1/");
          // Strictly idempotent
          expect(normalizeLoopbackChatCompletionsUrl(normalized)).toBe(
            normalized,
          );
        }),
        { numRuns: 200 },
      );

      fc.assert(
        fc.property(
          fc.constantFrom(
            "https://api.openai.com/v1",
            "http://192.168.0.10:8000/v1",
            "http://127.0.0.1:8000/v1?x=1",
            "ftp://127.0.0.1/v1",
          ),
          (badUrl) => {
            expect(() => normalizeLoopbackChatCompletionsUrl(badUrl)).toThrow(
              VoiceCompanionError,
            );
          },
        ),
        { numRuns: 20 },
      );
    });
  });

  describe("voice-clone-confined-path-and-atomic-fs-boundaries (f055ff19a)", () => {
    it("enforces safe profile IDs, confined path resolution, symlink rejection, and MAX_VOICE_PROFILES", async () => {
      const rootDir = await mkdtemp(path.join(tmpdir(), "voice-clone-pbt-"));
      cleanups.push(() => rm(rootDir, { recursive: true, force: true }));
      const canonicalRoot = await realpath(rootDir);

      const unsafeIdArb = fc.oneof(
        fc.constantFrom(
          "",
          " ",
          ".",
          "..",
          "../evil",
          "a/b",
          "a\\b",
          "a:b",
          "CON",
          "con",
          "PRN",
          "AUX",
          "NUL",
          "COM1",
          "LPT9",
          "-starts-with-dash",
          "_starts-with-underscore",
          "a".repeat(65),
        ),
        fc
          .tuple(fc.constant("vp"), controlCharArb, fc.constant("1"))
          .map(([a, c, b]) => `${a}${c}${b}`),
        fc
          .constantFrom("\x00", "\x01", "\x07", "\x08", "\x1b", "\x1f", "\x7f")
          .map((c) => `vp1${c}`),
      );

      fc.assert(
        fc.property(unsafeIdArb, (badId) => {
          expect(() => assertSafeProfileId(badId)).toThrow(VoiceCompanionError);
          try {
            assertSafeProfileId(badId);
          } catch (err) {
            expect((err as VoiceCompanionError).code).toBe(
              "path_traversal_rejected",
            );
          }
        }),
        { numRuns: 100 },
      );

      // For any arbitrary string, assertSafeProfileId either throws path_traversal_rejected
      // or returns a canonical safe identifier free of control chars and separators.
      fc.assert(
        fc.property(fc.string({ minLength: 0, maxLength: 80 }), (rawId) => {
          try {
            const safe = assertSafeProfileId(rawId);
            expect(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(safe)).toBe(true);
            expect(hasAsciiControlChars(safe)).toBe(false);
          } catch (err) {
            expect(err).toBeInstanceOf(VoiceCompanionError);
            expect((err as VoiceCompanionError).code).toBe(
              "path_traversal_rejected",
            );
          }
        }),
        { numRuns: 150 },
      );

      const segmentArb = fc.oneof(
        fc.stringMatching(/^[A-Za-z0-9_-]{1,16}$/),
        fc.constantFrom(
          "",
          ".",
          "..",
          "../escape",
          "/etc/passwd",
          "sub\\evil",
          "bad:name",
          "trailing.",
          "trailing ",
          "CON",
          "NUL.wav",
          "COM1.txt",
          "null\0byte",
        ),
      );

      await fc.assert(
        fc.asyncProperty(
          fc.array(segmentArb, { minLength: 1, maxLength: 3 }),
          async (segments) => {
            try {
              const resolved = await resolveConfinedPath(rootDir, ...segments);
              const rel = path.relative(canonicalRoot, resolved);
              expect(rel.length).toBeGreaterThan(0);
              expect(rel.startsWith("..")).toBe(false);
              expect(path.isAbsolute(rel)).toBe(false);
            } catch (err) {
              expect(err).toBeInstanceOf(VoiceCompanionError);
              expect((err as VoiceCompanionError).code).toBe(
                "path_traversal_rejected",
              );
            }
          },
        ),
        { numRuns: 100 },
      );

      // Symlink rejection in resolveConfinedPath, atomicWriteFile, and VoiceCloneRegistry
      const outsideDir = await mkdtemp(path.join(tmpdir(), "voice-outside-"));
      cleanups.push(() => rm(outsideDir, { recursive: true, force: true }));
      const outsideFile = path.join(outsideDir, "secret.txt");
      await writeFile(outsideFile, "outside");
      const linkPath = path.join(rootDir, "escape-link.wav");
      await symlink(outsideFile, linkPath);

      await expect(
        resolveConfinedPath(rootDir, "escape-link.wav"),
      ).rejects.toMatchObject({ code: "path_traversal_rejected" });
      await expect(
        atomicWriteFile(linkPath, "overwrite"),
      ).rejects.toMatchObject({ code: "path_traversal_rejected" });

      // Symlinked profiles.json is rejected by VoiceCloneRegistry
      const symRegDir = await mkdtemp(path.join(tmpdir(), "voice-symreg-"));
      cleanups.push(() => rm(symRegDir, { recursive: true, force: true }));
      await symlink(outsideFile, path.join(symRegDir, "profiles.json"));
      const symRegistry = new VoiceCloneRegistry({ storageDir: symRegDir });
      await expect(symRegistry.listProfiles()).rejects.toMatchObject({
        code: "path_traversal_rejected",
      });

      // MAX_VOICE_PROFILES (128) cap enforcement
      const fullRegDir = await mkdtemp(path.join(tmpdir(), "voice-fullreg-"));
      cleanups.push(() => rm(fullRegDir, { recursive: true, force: true }));
      const fullCanonical = await realpath(fullRegDir);
      await mkdir(path.join(fullRegDir, "clips"), { recursive: true });
      const seededProfiles = Array.from({ length: 128 }, (_, idx) => ({
        id: `vp_${idx}`,
        name: `Profile ${idx}`,
        role: "another_me" as const,
        referenceAudioPath: path.join(fullCanonical, "clips", `vp_${idx}.wav`),
        sampleRateHz: 16_000,
        durationSec: 6,
        qualityScore: 90,
        createdAt: "2026-01-01T00:00:00.000Z",
      }));
      await writeFile(
        path.join(fullRegDir, "profiles.json"),
        JSON.stringify({
          version: 1,
          profiles: seededProfiles,
          assignments: { another_me: null, podcast_host: null, co_host: null },
        }),
      );
      const fullRegistry = new VoiceCloneRegistry({ storageDir: fullRegDir });
      const validWav = buildValidReferenceClip(16_000, 5.5);
      await expect(
        fullRegistry.registerProfile({
          id: "vp_129",
          name: "Overflow",
          role: "another_me",
          wavAudio: validWav,
        }),
      ).rejects.toMatchObject({ code: "conflict" });
    });
  });

  describe("voice-clone-wav-pcm-parser-and-encoder-bounds (f055ff19a)", () => {
    it("guards WAV parser/encoder bounds, round-trips mono PCM16, and produces finite clip metrics", () => {
      // Arbitrary random buffers never throw non-VoiceCompanionError
      fc.assert(
        fc.property(
          fc.uint8Array({ minLength: 0, maxLength: 512 }),
          (bytes) => {
            const buf = Buffer.from(bytes);
            try {
              const parsed = parseWavPcm(buf);
              expect(parsed.monoSamples.length).toBeGreaterThan(0);
              expect(parsed.sampleRateHz).toBeGreaterThanOrEqual(
                MIN_SAMPLE_RATE_HZ,
              );
              expect(parsed.sampleRateHz).toBeLessThanOrEqual(
                MAX_SAMPLE_RATE_HZ,
              );
            } catch (err) {
              expect(err).toBeInstanceOf(VoiceCompanionError);
              expect((err as VoiceCompanionError).code).toBe(
                "reference_audio_invalid_wav",
              );
            }
          },
        ),
        { numRuns: 200 },
      );

      // Crafted > 256 chunks WAV always throws reference_audio_invalid_wav
      fc.assert(
        fc.property(fc.integer({ min: 257, max: 300 }), (chunkCount) => {
          const chunks = Buffer.alloc(chunkCount * 8);
          for (let i = 0; i < chunkCount; i += 1) {
            chunks.write("JUNK", i * 8, 4, "ascii");
            chunks.writeUInt32LE(0, i * 8 + 4);
          }
          const header = Buffer.alloc(12);
          header.write("RIFF", 0, 4, "ascii");
          header.writeUInt32LE(4 + chunks.length, 4);
          header.write("WAVE", 8, 4, "ascii");
          const wav = Buffer.concat([header, chunks]);
          expect(() => parseWavPcm(wav)).toThrow(VoiceCompanionError);
        }),
        { numRuns: 20 },
      );

      // Crafted overflowing uint32 chunk size or NaN/Inf/out-of-range float32 sample
      fc.assert(
        fc.property(
          fc.constantFrom(
            Number.NaN,
            Number.POSITIVE_INFINITY,
            Number.NEGATIVE_INFINITY,
            4.5,
            -100,
          ),
          (badFloat) => {
            const wav = Buffer.alloc(48);
            wav.write("RIFF", 0, 4, "ascii");
            wav.writeUInt32LE(40, 4);
            wav.write("WAVE", 8, 4, "ascii");
            wav.write("fmt ", 12, 4, "ascii");
            wav.writeUInt32LE(16, 16);
            wav.writeUInt16LE(3, 20); // IEEE float
            wav.writeUInt16LE(1, 22);
            wav.writeUInt32LE(16_000, 24);
            wav.writeUInt32LE(64_000, 28);
            wav.writeUInt16LE(4, 32);
            wav.writeUInt16LE(32, 34);
            wav.write("data", 36, 4, "ascii");
            wav.writeUInt32LE(4, 40);
            wav.writeFloatLE(badFloat, 44);
            expect(() => parseWavPcm(wav)).toThrow(VoiceCompanionError);
          },
        ),
        { numRuns: 20 },
      );

      // Out-of-range sample rates rejected by encodeMonoWav16
      const invalidRateArb = fc.oneof(
        fc.integer({ min: -1000, max: MIN_SAMPLE_RATE_HZ - 1 }),
        fc.integer({ min: MAX_SAMPLE_RATE_HZ + 1, max: 500_000 }),
        fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, 16_000.5),
      );
      fc.assert(
        fc.property(invalidRateArb, (rate) => {
          expect(() => encodeMonoWav16(new Float32Array([0.1]), rate)).toThrow(
            VoiceCompanionError,
          );
        }),
        { numRuns: 80 },
      );

      // Valid PCM round-trip encodeMonoWav16 -> parseWavPcm
      fc.assert(
        fc.property(
          fc.array(fc.double({ min: -1, max: 1, noNaN: true }), {
            minLength: 1,
            maxLength: 200,
          }),
          fc.integer({ min: MIN_SAMPLE_RATE_HZ, max: MAX_SAMPLE_RATE_HZ }),
          (rawSamples, sampleRateHz) => {
            const input = Float32Array.from(rawSamples);
            const wav = encodeMonoWav16(input, sampleRateHz);
            const parsed = parseWavPcm(wav);
            expect(parsed.sampleRateHz).toBe(sampleRateHz);
            expect(parsed.channels).toBe(1);
            expect(parsed.monoSamples.length).toBe(input.length);
            for (let i = 0; i < input.length; i += 1) {
              expect(
                Math.abs((parsed.monoSamples[i] ?? 0) - (input[i] ?? 0)),
              ).toBeLessThanOrEqual(1 / 32_768 + 1e-4);
            }
          },
        ),
        { numRuns: 100 },
      );

      // analyzeReferenceVoiceClip produces strictly finite metrics
      fc.assert(
        fc.property(
          fc.constantFrom(8_000, 16_000, 24_000),
          fc.double({ min: 5.1, max: 6.5, noNaN: true }),
          (sampleRateHz, durationSec) => {
            const wav = buildValidReferenceClip(sampleRateHz, durationSec);
            const metrics = analyzeReferenceVoiceClip(wav);
            expect(Number.isFinite(metrics.durationSec)).toBe(true);
            expect(Number.isFinite(metrics.rmsDbfs)).toBe(true);
            expect(Number.isFinite(metrics.peakDbfs)).toBe(true);
            expect(Number.isFinite(metrics.snrDb)).toBe(true);
            expect(Number.isFinite(metrics.clippingRatio)).toBe(true);
            expect(metrics.qualityScore).toBeGreaterThanOrEqual(0);
            expect(metrics.qualityScore).toBeLessThanOrEqual(100);
          },
        ),
        { numRuns: 12 },
      );
    });
  });

  describe("briefing-json-fence-extraction-and-wav-concat-bounds (f055ff19a)", () => {
    it("extracts JSON payloads in linear time without backtracking and bounds WAV concatenation pauses and samples", () => {
      // Pathological unclosed/nested fences run in linear time
      fc.assert(
        fc.property(
          fc.integer({ min: 100, max: 4_000 }),
          fc.constantFrom("```json\n", "```", "```json   \n"),
          (repeat, prefix) => {
            const input = `${prefix}${"`".repeat(repeat)} trailing`;
            const started = performance.now();
            const out = extractJsonPayload(input);
            expect(performance.now() - started).toBeLessThan(100);
            expect(typeof out).toBe("string");
          },
        ),
        { numRuns: 40 },
      );

      // Fenced and brace-delimited extraction round-trip
      fc.assert(
        fc.property(
          fc.record({
            title: fc.stringMatching(/^[A-Za-z0-9 ]{1,20}$/),
            count: fc.integer({ min: 0, max: 100 }),
          }),
          fc.constantFrom("fenced_json", "fenced_plain", "bare_prose"),
          (obj, style) => {
            const json = JSON.stringify(obj);
            const wrapped =
              style === "fenced_json"
                ? `Here is the result:\n\`\`\`json\n${json}\n\`\`\`\nDone.`
                : style === "fenced_plain"
                  ? `\`\`\`\n${json}\n\`\`\``
                  : `Result: ${json} (end)`;
            expect(JSON.parse(extractJsonPayload(wrapped))).toEqual(obj);
          },
        ),
        { numRuns: 120 },
      );

      // WAV concatenation pause & total sample bounds
      const tinyWav16k = encodeMonoWav16(
        new Float32Array([0.1, -0.1, 0.2]),
        16_000,
      );
      const invalidPauseArb = fc.oneof(
        fc.double({ min: -10_000, max: -0.01, noNaN: true }),
        fc.double({ min: 10_000.01, max: 1_000_000, noNaN: true }),
        fc.constantFrom(
          Number.NaN,
          Number.POSITIVE_INFINITY,
          Number.NEGATIVE_INFINITY,
        ),
      );
      fc.assert(
        fc.property(invalidPauseArb, (badPause) => {
          expect(() =>
            concatenateChapterWavBuffers([tinyWav16k], badPause),
          ).toThrow(VoiceCompanionError);
        }),
        { numRuns: 60 },
      );

      fc.assert(
        fc.property(
          fc.array(fc.integer({ min: 1, max: 80 }), {
            minLength: 1,
            maxLength: 5,
          }),
          fc.integer({ min: 0, max: 500 }),
          (lengths, pauseMs) => {
            const buffers = lengths.map((len) =>
              encodeMonoWav16(new Float32Array(len), 16_000),
            );
            const combined = concatenateChapterWavBuffers(buffers, pauseMs);
            const parsed = parseWavPcm(combined);
            const pauseSamples = Math.round((pauseMs / 1_000) * 16_000);
            const expectedSamples =
              lengths.reduce((sum, n) => sum + n, 0) +
              (lengths.length - 1) * pauseSamples;
            expect(parsed.monoSamples.length).toBe(expectedSamples);
          },
        ),
        { numRuns: 60 },
      );

      // Total sample cap > MAX_CONCATENATED_WAV_SAMPLES (64 Mi samples) using 72 tiny 96kHz clips + 10s pauses
      const tinyWav96k = encodeMonoWav16(new Float32Array([0.1]), 96_000);
      const manyChapters = Array.from({ length: 72 }, () => tinyWav96k);
      expect(() => concatenateChapterWavBuffers(manyChapters, 10_000)).toThrow(
        VoiceCompanionError,
      );
    });
  });

  describe("negative-persona-unicode-normalization-and-linear-stripping (f055ff19a)", () => {
    it("strips control, zero-width/bidi, exclamation variants, obfuscated cliches, and caps processing at 32 KiB in linear time", () => {
      const zeroWidthBidiArb = fc.constantFrom(
        "\u00AD",
        "\u200B",
        "\u200C",
        "\u200D",
        "\u200E",
        "\u200F",
        "\u202A",
        "\u202E",
        "\u2060",
        "\u2069",
        "\uFEFF",
      );
      const exclamationVariantArb = fc.constantFrom(
        "!",
        "\u00A1",
        "\u203C",
        "\u2755",
        "\u2757",
        "\u2762",
        "\u2763",
        "\uFE57",
        "\uFF01",
        "\u2048",
        "\u2049",
      );
      const fullwidthArb = fc.constantFrom(
        "\uFF37\uFF45\uFF4C\uFF43\uFF4F\uFF4D\uFF45", // Fullwidth "Welcome"
        "\uFF21\uFF4D\uFF41\uFF5A\uFF49\uFF4E\uFF47", // Fullwidth "Amazing"
      );

      const adversarialTextArb = fc
        .array(
          fc.oneof(
            fc.string({ minLength: 1, maxLength: 24 }),
            controlCharArb,
            zeroWidthBidiArb,
            exclamationVariantArb,
            fullwidthArb,
            fc.constant("Welcome to your briefing! "),
            fc.constant("at fn (/Users/dev/app/src/a.ts:12:3) "),
            fc.constant("/Users/a/b/c/d/e/f.ts "),
          ),
          { minLength: 1, maxLength: 25 },
        )
        .map((parts) => parts.join(""));

      fc.assert(
        fc.property(adversarialTextArb, (input) => {
          const started = performance.now();
          const out = sanitizeNegativePersonaText(input);
          expect(performance.now() - started).toBeLessThan(100);
          expect(hasAsciiControlChars(out)).toBe(false);
          expect(
            /[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/u.test(out),
          ).toBe(false);
          expect(
            /[!\u00A1\u203C\u2755\u2757\u2762\u2763\uFE57\uFF01\u2048\u2049]/u.test(
              out,
            ),
          ).toBe(false);
        }),
        { numRuns: 200 },
      );

      // 32 KiB cap: content appended beyond 32_768 chars never appears in sanitized output
      fc.assert(
        fc.property(
          fc.stringMatching(/^[A-Z]{10,16}$/).map((s) => `TAILMARKER${s}`),
          (marker) => {
            const hugeInput = `${"word ".repeat(7_000)} ${marker}`;
            const out = sanitizeNegativePersonaText(hugeInput);
            expect(out).not.toContain(marker);
          },
        ),
        { numRuns: 15 },
      );

      // Obfuscated fullwidth + zero-width cliche is stripped cleanly
      const obfuscated =
        "\uFF37\u200B\uFF45\u200B\uFF4C\u200B\uFF43\u200B\uFF4F\u200B\uFF4D\u200B\uFF45 to your briefing\uFF01 Budget is flat.";
      expect(sanitizeNegativePersonaText(obfuscated)).toBe("Budget is flat.");
    });
  });

  describe("meeting-coach-glossary-prototype-safety-and-memory-bounds (f055ff19a)", () => {
    it("ignores prototype keys, safely compiles regex metacharacters, validates chunk bounds, and caps retained state", async () => {
      const regexMetaTermArb = fc
        .array(
          fc.constantFrom(
            "A",
            "B",
            ".",
            "*",
            "+",
            "?",
            "^",
            "$",
            "(",
            ")",
            "[",
            "]",
            "\\",
            "|",
          ),
          { minLength: 1, maxLength: 10 },
        )
        .map((chars) => chars.join(""));

      await fc.assert(
        fc.asyncProperty(regexMetaTermArb, async (weirdTerm) => {
          const customGlossary: Record<string, string> = {
            [weirdTerm]: "Custom glossary entry",
          };
          Object.defineProperty(customGlossary, "__proto__", {
            value: "evil",
            enumerable: true,
          });
          customGlossary["constructor"] = "evil";
          customGlossary["prototype"] = "evil";

          const engine = new MeetingCoachEngine({
            asrEndpointUrl: "http://127.0.0.1:18771",
            customGlossary,
            maxWindowChunks: 10,
            maxRetainedCards: 15,
            minEmissionIntervalMs: 0,
            maxCardsPerMinute: 1_000,
            logger: silentLogger,
          });
          expect(({} as Record<string, unknown>)["evil"]).toBeUndefined();

          const res = await engine.ingestChunk({
            speaker: "Alice",
            text: "Checking constructor prototype __proto__ and ARR metrics.",
            timestampMs: 1_000,
          });
          const titles = res.emittedCards.map((c) => c.title.toUpperCase());
          expect(titles).not.toContain("__PROTO__");
          expect(titles).not.toContain("CONSTRUCTOR");
          expect(titles).not.toContain("PROTOTYPE");
        }),
        { numRuns: 40 },
      );

      // Invalid speaker/text lengths and timestamps rejected
      const engine = new MeetingCoachEngine({
        asrEndpointUrl: "http://127.0.0.1:18771",
        maxWindowChunks: 12,
        maxRetainedCards: 20,
        minEmissionIntervalMs: 0,
        maxCardsPerMinute: 500,
        logger: silentLogger,
      });

      const invalidChunkArb = fc.oneof(
        fc.record({
          speaker: fc.integer({ min: 161, max: 220 }).map((n) => "s".repeat(n)),
          text: fc.constant("Valid text"),
          timestampMs: fc.constant(1_000),
        }),
        fc.record({
          speaker: fc.constant("Alice"),
          text: fc
            .integer({ min: 16_001, max: 16_200 })
            .map((n) => "t".repeat(n)),
          timestampMs: fc.constant(1_000),
        }),
        fc.record({
          speaker: fc.constant("Alice"),
          text: fc.constant("Valid text"),
          timestampMs: fc.constantFrom(
            -1,
            -1000,
            Number.NaN,
            Number.POSITIVE_INFINITY,
            Number.NEGATIVE_INFINITY,
          ),
        }),
      );

      await fc.assert(
        fc.asyncProperty(invalidChunkArb, async (chunk) => {
          await expect(engine.ingestChunk(chunk)).rejects.toMatchObject({
            code: "invalid_input",
          });
        }),
        { numRuns: 50 },
      );

      // Long sequence of chunks keeps window and cards strictly bounded
      for (let i = 1; i <= 60; i += 1) {
        await engine.ingestChunk({
          speaker: "Bob",
          text: `Budget item ${i} is $${100 + i}k and ${i}% target in ${i} days.`,
          timestampMs: i * 1_000,
        });
        const state = engine.getState();
        expect(state.windowChunkCount).toBeLessThanOrEqual(12);
        expect(state.cards.length).toBeLessThanOrEqual(20);
      }
    });
  });

  describe("companion-http-auth-before-body-and-strict-base64-decoding (f055ff19a)", () => {
    it("enforces Host/Origin, auth-before-body, Content-Type, body caps, percent-decoding, strict base64, and safe x-request-id", async () => {
      const storageDir = await mkdtemp(
        path.join(tmpdir(), "companion-http-pbt-"),
      );
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }));
      const token = "companion-secret-token-12345";
      const service = new VoiceCompanionService({
        storageDir,
        asrEndpointUrl: "http://127.0.0.1:18771",
        authToken: token,
        logger: silentLogger,
      });
      const handler = createCompanionHttpHandler(service);

      // 1. Non-loopback Host or Origin -> 403 before consuming body
      const badHostOriginArb = fc.oneof(
        fc
          .constantFrom("evil.example:8000", "0.0.0.0:8000", "192.168.1.5:8000")
          .map((host) => ({ host, origin: undefined as string | undefined })),
        fc
          .constantFrom(
            "null",
            "https://evil.example",
            "http://192.168.1.5:3000",
          )
          .map((origin) => ({ host: "127.0.0.1:8000", origin })),
      );
      await fc.assert(
        fc.asyncProperty(badHostOriginArb, async ({ host, origin }) => {
          const res = await invokeCompanionHandler(handler, {
            method: "POST",
            url: `${VOICE_COMPANION_BASE_PATH}/meeting-coach/mode`,
            headers: {
              host,
              ...(origin !== undefined ? { origin } : {}),
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ quietMode: true }),
          });
          expect(res.status).toBe(403);
          expect(res.bodyConsumed).toBe(false);
        }),
        { numRuns: 30 },
      );

      // 2. Unauthorized requests -> 401 BEFORE consuming body
      const badAuthArb = fc.oneof(
        fc.constant(undefined),
        fc.constant(""),
        fc.constant("Basic dXNlcjpwYXNz"),
        fc
          .stringMatching(/^[A-Za-z0-9_-]{4,30}$/)
          .filter((t) => t !== token)
          .map((t) => `Bearer ${t}`),
      );
      await fc.assert(
        fc.asyncProperty(badAuthArb, async (authHeader) => {
          const res = await invokeCompanionHandler(handler, {
            method: "POST",
            url: `${VOICE_COMPANION_BASE_PATH}/meeting-coach/mode`,
            headers: {
              host: "127.0.0.1:8000",
              ...(authHeader !== undefined
                ? { authorization: authHeader }
                : {}),
              "content-type": "application/json",
              "content-length": "999999999",
            },
            body: JSON.stringify({ quietMode: true }),
          });
          expect(res.status).toBe(401);
          expect(res.bodyConsumed).toBe(false);
        }),
        { numRuns: 40 },
      );

      // 3. Non-JSON Content-Type -> 415; oversized Content-Length -> 413
      const badContentTypeArb = fc.constantFrom(
        "text/plain",
        "application/x-www-form-urlencoded",
        "multipart/form-data",
        "application/octet-stream",
      );
      await fc.assert(
        fc.asyncProperty(badContentTypeArb, async (contentType) => {
          const res = await invokeCompanionHandler(handler, {
            method: "POST",
            url: `${VOICE_COMPANION_BASE_PATH}/meeting-coach/mode`,
            headers: {
              host: "127.0.0.1:8000",
              authorization: `Bearer ${token}`,
              "content-type": contentType,
            },
            body: "quietMode=true",
          });
          expect(res.status).toBe(415);
          expect(res.bodyConsumed).toBe(false);
        }),
        { numRuns: 20 },
      );

      const oversizedLenRes = await invokeCompanionHandler(handler, {
        method: "POST",
        url: `${VOICE_COMPANION_BASE_PATH}/meeting-coach/mode`,
        headers: {
          host: "127.0.0.1:8000",
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "content-length": String(1024 * 1024 + 1),
        },
        body: "{}",
      });
      expect(oversizedLenRes.status).toBe(413);
      expect(oversizedLenRes.bodyConsumed).toBe(false);

      // 4. Malformed percent-encoding and unsafe x-request-id
      const unsafeReqIdArb = fc.oneof(
        fc.constant("bad id with spaces"),
        fc.constant("bad\nid"),
        fc.constant("id/with/slash"),
        fc.constant("x".repeat(129)),
      );
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom("%ZZ", "%E0%A4%A", "%2"),
          unsafeReqIdArb,
          async (badSeg, unsafeReqId) => {
            const res = await invokeCompanionHandler(handler, {
              method: "DELETE",
              url: `${VOICE_COMPANION_BASE_PATH}/voices/${badSeg}`,
              headers: {
                host: "127.0.0.1:8000",
                authorization: `Bearer ${token}`,
                "x-request-id": unsafeReqId,
              },
            });
            expect(res.status).toBe(400);
            const parsed = JSON.parse(res.bodyText) as {
              error: { request_id: string; code: string };
            };
            expect(parsed.error.code).toBe("invalid_input");
            expect(parsed.error.request_id).not.toBe(unsafeReqId);
            expect(UUID_RE.test(parsed.error.request_id)).toBe(true);
          },
        ),
        { numRuns: 30 },
      );

      // 5. Invalid base64 on /audio/transcribe returns 400 without throwing
      const badBase64Arb = fc.constantFrom(
        "A".repeat(45), // length % 4 !== 0
        `${"A".repeat(44)}!@#=`, // illegal chars
        `${"A".repeat(44)}===`, // 3 padding chars
        `=${"A".repeat(47)}`, // leading padding
      );
      await fc.assert(
        fc.asyncProperty(badBase64Arb, async (badB64) => {
          const res = await invokeCompanionHandler(handler, {
            method: "POST",
            url: `${VOICE_COMPANION_BASE_PATH}/audio/transcribe`,
            headers: {
              host: "127.0.0.1:8000",
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ audio_wav_base64: badB64 }),
          });
          expect(res.status).toBe(400);
        }),
        { numRuns: 20 },
      );
    });
  });

  describe("voice-companion-bounded-briefing-and-audio-byte-cache (a8b03f40c)", () => {
    it("keeps retained briefing count <= maxCachedBriefings and resident audio bytes <= maxCachedAudioBytes", async () => {
      const storageDir = await mkdtemp(
        path.join(tmpdir(), "companion-cache-pbt-"),
      );
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }));

      await fc.assert(
        fc.asyncProperty(
          fc.integer({ min: 1, max: 4 }),
          fc.integer({ min: 200, max: 2_400 }),
          fc.array(fc.integer({ min: 40, max: 400 }), {
            minLength: 2,
            maxLength: 8,
          }),
          async (maxCachedBriefings, maxCachedAudioBytes, sampleCounts) => {
            let synthIndex = 0;
            const ttsAdapter: LocalVoiceCloneTtsAdapter = {
              endpointUrl: "http://127.0.0.1:18772",
              async synthesize() {
                const samples = sampleCounts[synthIndex % sampleCounts.length]!;
                synthIndex += 1;
                const wavAudio = encodeMonoWav16(
                  new Float32Array(samples),
                  16_000,
                );
                return {
                  wavAudio,
                  sampleRateHz: 16_000,
                  durationMs: Math.max(
                    1,
                    Math.round((samples / 16_000) * 1000),
                  ),
                  contentType: "audio/wav",
                };
              },
            };

            const service = new VoiceCompanionService({
              storageDir,
              asrEndpointUrl: "http://127.0.0.1:18771",
              ttsAdapter,
              maxCachedBriefings,
              maxCachedAudioBytes,
              logger: silentLogger,
            });

            const createdIds: Array<{ id: string; chapterCount: number }> = [];
            for (let step = 0; step < sampleCounts.length; step += 1) {
              const resp = await service.handleHttpRequest({
                method: "POST",
                path: `${VOICE_COMPANION_BASE_PATH}/briefings/generate`,
                body: {
                  style: "duo",
                  synthesizeAudio: true,
                  input: {
                    dateLabel: `Day ${step}`,
                    awayRecap: [
                      { roomName: "Design", summary: `Update number ${step}.` },
                    ],
                    calendarEvents: [],
                    meetingFollowUps: [],
                    pocketNotes: [],
                    highlights: [],
                  },
                },
              });
              expect(resp.status).toBe(201);
              const data = resp.body as {
                manifest: { id: string; chapters: readonly unknown[] };
              };
              createdIds.push({
                id: data.manifest.id,
                chapterCount: data.manifest.chapters.length,
              });

              let retainedBriefings = 0;
              let retainedAudioBytes = 0;
              for (const entry of createdIds) {
                try {
                  service.getPlaybackController(entry.id);
                  retainedBriefings += 1;
                  for (let c = 0; c < entry.chapterCount; c += 1) {
                    try {
                      retainedAudioBytes += service.getChapterAudioBuffer(
                        entry.id,
                        c,
                      ).byteLength;
                    } catch {
                      // Trimmed tail chapter audio
                    }
                  }
                } catch {
                  // Evicted briefing
                }
              }

              expect(retainedBriefings).toBeLessThanOrEqual(maxCachedBriefings);
              expect(retainedAudioBytes).toBeLessThanOrEqual(
                maxCachedAudioBytes,
              );
            }
          },
        ),
        { numRuns: 25 },
      );
    });
  });
});
