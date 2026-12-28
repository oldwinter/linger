import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { fileLogger } from "../log.js";
import { tempDirectory } from "../test-support.js";
import {
  createPointNativeBridge,
  type PointNativeBridge,
} from "./native-ax.js";
import { sanitizeHelperStderr, StderrTailBuffer } from "./native-ax-spawn.js";

const activeBridges: PointNativeBridge[] = [];

function track<T extends PointNativeBridge>(bridge: T): T {
  activeBridges.push(bridge);
  return bridge;
}

afterEach(() => {
  while (activeBridges.length > 0) {
    activeBridges.pop()?.dispose();
  }
});

describe("native-ax stderr redaction hardening", () => {
  it("tracks PEM private key boundaries even after a >16KB truncated line", () => {
    const buf = new StderrTailBuffer(2_048);
    // Exceed 16,384-char cap, then emit PEM header split across dropped chunks.
    buf.append("x".repeat(17_000));
    buf.append("-----BEGIN ");
    buf.append("PRIVATE KEY-----\n");
    buf.append("MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSk_SECRET_PEM_BODY_1\n");
    buf.append("SECOND_SECRET_PEM_BODY_LINE_2");

    const internalSnapshot = JSON.stringify(buf);
    const tail = buf.read();
    expect(internalSnapshot).not.toContain("SECRET_PEM_BODY_1");
    expect(internalSnapshot).not.toContain("SECRET_PEM_BODY_LINE_2");
    expect(tail).not.toContain("SECRET_PEM_BODY_1");
    expect(tail).not.toContain("SECRET_PEM_BODY_LINE_2");
    expect(tail).toContain("[REDACTED]");

    // End PEM block and verify subsequent benign diagnostic line is preserved.
    buf.append("\n-----END PRIVATE KEY-----\n");
    buf.append("benign-after-pem\n");
    const afterPem = buf.read();
    expect(afterPem).toContain("benign-after-pem");
    expect(afterPem).not.toContain("SECRET_PEM_BODY_1");
  });

  it("tracks >16KB PEM BEGIN followed by >=70 trailing chars, boundary-split BEGIN, and same-line END+BEGIN", () => {
    // 1. >16KB line where BEGIN is followed in the same chunk by >= 70 chars.
    const longFollowBuf = new StderrTailBuffer(2_048);
    longFollowBuf.append("x".repeat(17_000));
    longFollowBuf.append(
      `-----BEGIN PRIVATE KEY-----${"a".repeat(100)}\nSECRET_AFTER_LONG_BEGIN\n`,
    );
    expect(JSON.stringify(longFollowBuf)).not.toContain(
      "SECRET_AFTER_LONG_BEGIN",
    );
    expect(longFollowBuf.read()).not.toContain("SECRET_AFTER_LONG_BEGIN");
    expect(longFollowBuf.read()).toContain("[REDACTED]");

    // 2. BEGIN marker split directly across the 16,384-char truncation boundary.
    const splitBoundaryBuf = new StderrTailBuffer(2_048);
    splitBoundaryBuf.append(`${"x".repeat(16_374)}-----BEGIN PRIVATE KEY----`);
    splitBoundaryBuf.append("-\nSECRET_SPLIT_16K_BOUNDARY\n");
    expect(JSON.stringify(splitBoundaryBuf)).not.toContain(
      "SECRET_SPLIT_16K_BOUNDARY",
    );
    expect(splitBoundaryBuf.read()).not.toContain("SECRET_SPLIT_16K_BOUNDARY");
    expect(splitBoundaryBuf.read()).toContain("[REDACTED]");

    // 3. Same-line END + BEGIN inside an active PEM block (both single chunk and split mid-BEGIN).
    const sameLineBuf = new StderrTailBuffer(2_048);
    sameLineBuf.append("-----BEGIN PRIVATE KEY-----\n");
    sameLineBuf.append("FIRST_KEY_SECRET\n");
    sameLineBuf.append(
      "-----END PRIVATE KEY----- -----BEGIN PRIVATE KEY-----\n",
    );
    sameLineBuf.append("SECOND_KEY_SECRET_AFTER_SAME_LINE\n");
    expect(JSON.stringify(sameLineBuf)).not.toContain("FIRST_KEY_SECRET");
    expect(JSON.stringify(sameLineBuf)).not.toContain(
      "SECOND_KEY_SECRET_AFTER_SAME_LINE",
    );
    expect(sameLineBuf.read()).not.toContain(
      "SECOND_KEY_SECRET_AFTER_SAME_LINE",
    );

    const splitSameLineBuf = new StderrTailBuffer(2_048);
    splitSameLineBuf.append("-----BEGIN PRIVATE KEY-----\n");
    splitSameLineBuf.append("-----END PRIVATE KEY----- -----BEG");
    splitSameLineBuf.append("IN PRIVATE KEY-----\n");
    splitSameLineBuf.append("THIRD_KEY_SECRET_SPLIT_SAME_LINE\n");
    expect(JSON.stringify(splitSameLineBuf)).not.toContain(
      "THIRD_KEY_SECRET_SPLIT_SAME_LINE",
    );
    expect(splitSameLineBuf.read()).not.toContain(
      "THIRD_KEY_SECRET_SPLIT_SAME_LINE",
    );
  });

  it("redacts quoted inline API/auth headers with spaces across split chunks", () => {
    const doubleQuoted = new StderrTailBuffer(512);
    doubleQuoted.append('err X-API-Key: "SECRET1');
    expect(JSON.stringify(doubleQuoted)).not.toContain("SECRET1");
    doubleQuoted.append(" SECRET2");
    expect(JSON.stringify(doubleQuoted)).not.toContain("SECRET2");
    doubleQuoted.append(' SECRET3" benign_suffix');
    expect(JSON.stringify(doubleQuoted)).not.toContain("SECRET3");
    const renderedDouble = doubleQuoted.read();
    expect(renderedDouble).toContain('X-API-Key: "[REDACTED]" benign_suffix');
    expect(renderedDouble).not.toContain("SECRET1");
    expect(renderedDouble).not.toContain("SECRET2");
    expect(renderedDouble).not.toContain("SECRET3");

    const singleQuoted = new StderrTailBuffer(512);
    singleQuoted.append("warn x-auth-token='TOK1");
    expect(JSON.stringify(singleQuoted)).not.toContain("TOK1");
    singleQuoted.append(" TOK2' ok");
    expect(JSON.stringify(singleQuoted)).not.toContain("TOK2");
    const renderedSingle = singleQuoted.read();
    expect(renderedSingle).toContain("x-auth-token='[REDACTED]' ok");
    expect(renderedSingle).not.toContain("TOK1");
    expect(renderedSingle).not.toContain("TOK2");
  });

  it("redacts unclosed-quote env/CLI secrets and additional header/query/scheme patterns", () => {
    const cases: readonly {
      readonly chunks: readonly string[];
      readonly forbidden: readonly string[];
    }[] = [
      {
        chunks: ['API_KEY="UNCLOSED_DOUBLE_SECRET', "_PART2"],
        forbidden: ["UNCLOSED_DOUBLE_SECRET", "_PART2"],
      },
      {
        chunks: ["TOKEN='UNCLOSED_SINGLE_SECRET", "_PART2"],
        forbidden: ["UNCLOSED_SINGLE_SECRET", "_PART2"],
      },
      {
        chunks: ['--token "UNCLOSED_FLAG_TOKEN', "_MORE"],
        forbidden: ["UNCLOSED_FLAG_TOKEN", "_MORE"],
      },
      {
        chunks: ["--api-key 'UNCLOSED_FLAG_KEY", "_MORE"],
        forbidden: ["UNCLOSED_FLAG_KEY", "_MORE"],
      },
      {
        chunks: ["Cookie=COOKIE_EQ_SECRET; theme=dark"],
        forbidden: ["COOKIE_EQ_SECRET"],
      },
      {
        chunks: ["Set-Cookie=SET_COOKIE_EQ_SECRET"],
        forbidden: ["SET_COOKIE_EQ_SECRET"],
      },
      {
        chunks: [
          "https://example.com/app?cookie=QUERY_COOKIE_SECRET&session_id=QUERY_SESS_SECRET&session-id=QUERY_SESS_DASH",
        ],
        forbidden: [
          "QUERY_COOKIE_SECRET",
          "QUERY_SESS_SECRET",
          "QUERY_SESS_DASH",
        ],
      },
      {
        chunks: ["Basic%20URLENC_BASIC_SECRET Bearer%20URLENC_BEARER_SECRET"],
        forbidden: ["URLENC_BASIC_SECRET", "URLENC_BEARER_SECRET"],
      },
      {
        chunks: [
          "x-api-key: XAPI_SECRET api-key=APIK_SECRET x-auth-token: XAUTH_SECRET x-access-token=XACC_SECRET",
        ],
        forbidden: [
          "XAPI_SECRET",
          "APIK_SECRET",
          "XAUTH_SECRET",
          "XACC_SECRET",
        ],
      },
    ];

    for (const tc of cases) {
      const buf = new StderrTailBuffer(512);
      for (const chunk of tc.chunks) {
        buf.append(chunk);
        const snap = JSON.stringify(buf);
        for (const secret of tc.forbidden) {
          expect(snap).not.toContain(secret);
        }
      }
      const rendered = buf.read();
      expect(rendered).toContain("[REDACTED]");
      for (const secret of tc.forbidden) {
        expect(rendered).not.toContain(secret);
      }
    }

    expect(sanitizeHelperStderr("x-api-key: direct-secret")).not.toContain(
      "direct-secret",
    );
  });

  it("redacts streamed unclosed-quote, header, query, and >16KB PEM bypasses through createPointNativeBridge and fileLogger", async () => {
    const dir = tempDirectory();
    const logDir = path.join(dir, "logs");
    mkdirSync(logDir, { recursive: true });
    const logger = fileLogger(logDir);
    const warnSpy = vi.fn();
    const bridgeLog = {
      info: (...args: unknown[]) => {
        const [msg, fields] = args;
        logger.info(
          typeof msg === "string" ? msg : "point-chat",
          fields && typeof fields === "object"
            ? (fields as Record<string, unknown>)
            : undefined,
        );
      },
      warn: (...args: unknown[]) => {
        warnSpy(...args);
        const [msg, fields] = args;
        logger.warn(
          typeof msg === "string" ? msg : "point-chat",
          fields && typeof fields === "object"
            ? (fields as Record<string, unknown>)
            : undefined,
        );
      },
    };

    const helperPath = path.join(dir, "bypass-stream-helper.mjs");
    writeFileSync(
      helperPath,
      `
      const chunks = [
        "x".repeat(17000) + "-----BEGIN PRIVATE KEY-----\\n",
        "PEM_STREAM_SECRET_BODY\\n-----END PRIVATE KEY-----\\n",
        'API_KEY="UNCLOSED_STREAM_API_KEY\\n--token "UNCLOSED_STREAM_FLAG\\n',
        "Cookie=STREAM_COOKIE_EQ\\n?session_id=STREAM_SESSION_ID\\n",
        "Basic%20STREAM_BASIC_PCT20 x-api-key: STREAM_XAPI_HEADER",
      ];
      chunks.forEach((chunk, idx) => {
        setTimeout(() => process.stderr.write(chunk), idx * 45);
      });
      setTimeout(() => process.exit(1), chunks.length * 45 + 60);
      `,
      "utf8",
    );

    let dataEvents = 0;
    const bridge = track(
      createPointNativeBridge({
        platform: "darwin",
        helperBinaryPath: helperPath,
        readyTimeoutMs: 1_500,
        log: bridgeLog,
        onHelperStderrChunk: () => {
          dataEvents += 1;
        },
      }),
    );

    await bridge.warmup();
    expect(dataEvents).toBeGreaterThanOrEqual(2);

    await logger.close();
    const logText = readdirSync(logDir)
      .filter((f) => f.endsWith(".log"))
      .map((f) => readFileSync(path.join(logDir, f), "utf8"))
      .join("\n");
    const callbackText = JSON.stringify(warnSpy.mock.calls);

    for (const target of [callbackText, logText]) {
      expect(target).toContain("[REDACTED]");
      for (const secret of [
        "PEM_STREAM_SECRET_BODY",
        "UNCLOSED_STREAM_API_KEY",
        "UNCLOSED_STREAM_FLAG",
        "STREAM_COOKIE_EQ",
        "STREAM_SESSION_ID",
        "STREAM_BASIC_PCT20",
        "STREAM_XAPI_HEADER",
      ]) {
        expect(target).not.toContain(secret);
      }
    }
  });
});
