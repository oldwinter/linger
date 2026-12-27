import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../cli.js";
import { writeCliConfig } from "../test-support/cli-config.js";
import { startMcpHttpServer } from "./http-transport.js";
import {
  JSONRPC_ERROR,
  MAX_MCP_BODY_BYTES,
  timingSafeTokenEqual,
} from "./protocol.js";
import { createMcpServer, resolveHttpAuthToken } from "./server.js";

const tempRoots: string[] = [];

afterEach(() => {
  tempRoots
    .splice(0)
    .forEach((root) => rmSync(root, { recursive: true, force: true }));
});

async function sendRawHttpRequest(
  port: number,
  rawRequest: string,
): Promise<{
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}> {
  return await new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port }, () => {
      socket.write(rawRequest);
    });
    const chunks: Buffer[] = [];
    let settled = false;
    const parseAndResolve = () => {
      if (settled) return;
      settled = true;
      const full = Buffer.concat(chunks).toString("utf8");
      const splitIdx = full.indexOf("\r\n\r\n");
      const head = splitIdx >= 0 ? full.slice(0, splitIdx) : full;
      const body = splitIdx >= 0 ? full.slice(splitIdx + 4) : "";
      const [statusLine, ...headerLines] = head.split("\r\n");
      const statusMatch = /^HTTP\/1\.\d (\d{3})/u.exec(statusLine ?? "");
      const headers: Record<string, string> = {};
      for (const line of headerLines) {
        const colon = line.indexOf(":");
        if (colon > 0) {
          headers[line.slice(0, colon).trim().toLowerCase()] = line
            .slice(colon + 1)
            .trim();
        }
      }
      resolve({
        statusCode: statusMatch ? Number(statusMatch[1]) : 0,
        headers,
        body,
      });
    };
    socket.on("data", (chunk: Buffer | string) =>
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8")),
    );
    socket.on("error", (err) => {
      if (chunks.length > 0) {
        parseAndResolve();
        return;
      }
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    socket.on("end", parseAndResolve);
  });
}

describe("teamhub mcp serve CLI validation, stdio framing, and loopback HTTP security", () => {
  it("rejects non-loopback hosts, leading-hyphen flag values, and invalid combinations with exit 2", async () => {
    const neverFetch = vi.fn<typeof fetch>(async () => {
      throw new Error("Validation failure must never call fetch");
    });
    const runServe = async (args: readonly string[]) => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const code = await runCli(["mcp", "serve", ...args, "--json"], {
        cwd: "/",
        env: {},
        fetch: neverFetch,
        stdout: (chunk) => {
          stdout.push(chunk);
        },
        stderr: (chunk) => {
          stderr.push(chunk);
        },
      });
      return { code, stdout: stdout.join(""), stderr: stderr.join("") };
    };

    const invalidCases: ReadonlyArray<readonly string[]> = [
      ["--transport", "http", "--host", "0.0.0.0"],
      ["--transport", "http", "--host", "::"],
      ["--transport", "http", "--host", "192.168.1.50"],
      ["--transport", "http", "--host", "example.com"],
      ["--transport", "--read-only"],
      ["--transport", "http", "--host", "--read-only"],
      ["--transport", "http", "--port", "--read-only"],
      ["--transport", "http", "--port", "70000"],
      ["--transport", "http", "--auth-token", "--read-only"],
      ["--transport", "http", "--auth-token", "short"],
      ["--transport", "stdio", "--host", "127.0.0.1"],
      ["--transport", "stdio", "--port", "8080"],
      ["--transport", "stdio", "--auth-token", "valid-token-12345"],
      ["--transport", "websocket"],
    ];

    for (const args of invalidCases) {
      const res = await runServe(args);
      expect(res.code, args.join(" ")).toBe(2);
      expect(res.stdout, args.join(" ")).toBe("");
      const parsed = JSON.parse(res.stderr) as {
        error: { next_action: string };
      };
      expect(parsed.error.next_action, args.join(" ")).toBe("fix_arguments");
    }

    expect(neverFetch).not.toHaveBeenCalled();
  });

  it("frames stdio JSON-RPC across split chunks, handles malformed lines, shuts down cleanly on EOF, and emits zero non-protocol stdout", async () => {
    const encoder = new TextEncoder();
    const msg1 = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" },
    });
    const notif = JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    const msg2 = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "discover_capabilities",
        arguments: { query: "\u4e2a\u4eba\u76ee\u6807", limit: 3 },
      },
    });
    const badLine = "{broken-json";
    const msg3 = JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "ping",
    });

    // Split bytes intentionally mid-JSON and mid-UTF-8 multibyte character!
    const combined = encoder.encode(
      `${msg1}\n${notif}\r\n${msg2}\n${badLine}\n${msg3}`,
    );
    const chunks: Uint8Array[] = [];
    for (let offset = 0; offset < combined.length; offset += 7) {
      chunks.push(combined.subarray(offset, offset + 7));
    }

    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];

    const code = await runCli(["mcp", "serve", "--transport", "stdio"], {
      cwd: "/",
      env: {},
      fetch: async () => {
        throw new Error("stdio offline smoke must not call fetch");
      },
      stdin: (async function* () {
        for (const chunk of chunks) {
          yield chunk;
        }
      })(),
      stdout: (text) => {
        stdoutChunks.push(text);
      },
      stderr: (text) => {
        stderrChunks.push(text);
      },
    });

    expect(code).toBe(0);
    expect(stderrChunks.join("")).toBe("");

    // Every non-empty line on stdout MUST be a valid JSON-RPC 2.0 frame.
    const lines = stdoutChunks
      .join("")
      .split("\n")
      .filter((line) => line.length > 0);
    expect(lines).toHaveLength(4);

    const frames = lines.map(
      (line) => JSON.parse(line) as Record<string, unknown>,
    );
    expect(frames[0]?.id).toBe(1);
    expect(frames[0]?.jsonrpc).toBe("2.0");

    expect(frames[1]?.id).toBe(2);
    const discoverText = (
      frames[1]?.result as { content: Array<{ text: string }> }
    ).content[0]!.text;
    expect(discoverText).toContain("pulse goals");

    expect(frames[2]?.id).toBeNull();
    expect((frames[2]?.error as { code: number }).code).toBe(
      JSONRPC_ERROR.PARSE_ERROR,
    );

    expect(frames[3]).toEqual({ jsonrpc: "2.0", id: 3, result: {} });
  });

  it("enforces Bearer timingSafeEqual auth, loopback Host/Origin, 1 MiB body limit, Content-Type, no-store, and clean shutdown on HTTP", async () => {
    const authToken = "test_mcp_bearer_token_abcdef0123456789";
    const mcp = createMcpServer({
      cwd: "/",
      env: {},
      fetch: async () => {
        throw new Error("HTTP security test must not call TeamHub API");
      },
      readOnly: true,
    });

    // Hard fail-closed even if startMcpHttpServer is called directly with 0.0.0.0.
    await expect(
      startMcpHttpServer((raw) => mcp.handleHttpRawJson(raw), {
        host: "0.0.0.0",
        port: 0,
        authToken,
        readOnly: true,
      }),
    ).rejects.toThrow(/non-loopback/iu);

    const running = await startMcpHttpServer(
      (raw) => mcp.handleHttpRawJson(raw),
      {
        host: "127.0.0.1",
        port: 0,
        authToken,
        readOnly: true,
      },
    );

    try {
      // 1. Health endpoint works on loopback without exposing secrets.
      const health = await fetch(running.healthUrl);
      expect(health.status).toBe(200);
      expect(health.headers.get("cache-control")).toBe("no-store");
      const healthBody = (await health.json()) as Record<string, unknown>;
      expect(healthBody).toEqual({
        status: "ok",
        transport: "http",
        read_only: true,
      });
      expect(JSON.stringify(healthBody)).not.toContain(authToken);

      // 2. Missing and wrong Bearer tokens -> 401 + Cache-Control: no-store.
      const noAuth = await fetch(running.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      expect(noAuth.status).toBe(401);
      expect(noAuth.headers.get("cache-control")).toBe("no-store");

      const wrongAuth = await fetch(running.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer wrong_token_value_0000000000",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      expect(wrongAuth.status).toBe(401);
      expect(wrongAuth.headers.get("cache-control")).toBe("no-store");

      // 3. Non-loopback Origin -> 403 Forbidden (cross-site / DNS rebinding defense).
      for (const badOrigin of [
        "https://evil.example",
        "http://localhost.evil.com",
        "http://127.0.0.1.evil.com",
        "null",
      ]) {
        const res = await fetch(running.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${authToken}`,
            origin: badOrigin,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
        });
        expect(res.status, badOrigin).toBe(403);
        expect(res.headers.get("cache-control"), badOrigin).toBe("no-store");
      }

      // Valid loopback Origin -> allowed (200).
      const goodOrigin = await fetch(running.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${authToken}`,
          origin: "http://127.0.0.1:5173",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      expect(goodOrigin.status).toBe(200);
      expect(goodOrigin.headers.get("cache-control")).toBe("no-store");
      expect(await goodOrigin.json()).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: {},
      });

      // 4. Non-loopback Host header via raw TCP socket -> 403 Forbidden.
      for (const badHost of [
        "evil.example:8080",
        "0.0.0.0:8080",
        "192.168.1.5:8080",
        "localhost.attacker.tld",
      ]) {
        const rawRes = await sendRawHttpRequest(
          running.port,
          `POST /mcp HTTP/1.1\r\nHost: ${badHost}\r\nAuthorization: Bearer ${authToken}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
        );
        expect(rawRes.statusCode, badHost).toBe(403);
        expect(rawRes.headers["cache-control"], badHost).toBe("no-store");
      }

      // 5. Non-JSON Content-Type -> 415 Unsupported Media Type.
      const badContentType = await fetch(running.url, {
        method: "POST",
        headers: {
          "content-type": "text/plain",
          authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      expect(badContentType.status).toBe(415);
      expect(badContentType.headers.get("cache-control")).toBe("no-store");

      // 6. Oversized body (> 1 MiB) -> 413 Payload Too Large (both Content-Length and chunked).
      const hugePayload = "a".repeat(MAX_MCP_BODY_BYTES + 1024);
      const tooLarge = await fetch(running.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${authToken}`,
        },
        body: hugePayload,
      });
      expect(tooLarge.status).toBe(413);
      expect(tooLarge.headers.get("cache-control")).toBe("no-store");

      const chunkSize = 256 * 1024;
      const chunkHex = chunkSize.toString(16);
      const chunkBody = "x".repeat(chunkSize);
      const rawChunked =
        `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${running.port}\r\nAuthorization: Bearer ${authToken}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n` +
        `${chunkHex}\r\n${chunkBody}\r\n`.repeat(5) +
        "0\r\n\r\n";
      const chunkedTooLarge = await sendRawHttpRequest(
        running.port,
        rawChunked,
      );
      expect(chunkedTooLarge.statusCode).toBe(413);
      expect(chunkedTooLarge.headers["cache-control"]).toBe("no-store");

      // 7. Valid notification -> 202 Accepted.
      const notif = await fetch(running.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/initialized",
        }),
      });
      expect(notif.status).toBe(202);
      expect(notif.headers.get("cache-control")).toBe("no-store");

      // 8. Valid tools/list over HTTP -> 200 with 3 tools.
      const toolsRes = await fetch(running.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" }),
      });
      expect(toolsRes.status).toBe(200);
      const toolsJson = (await toolsRes.json()) as {
        id: number;
        result: { tools: Array<{ name: string }> };
      };
      expect(toolsJson.id).toBe(7);
      expect(toolsJson.result.tools).toHaveLength(3);
    } finally {
      await running.close();
    }
  });

  it("requires explicit HTTP auth token, validates programmatically, guards empty timingSafeTokenEqual, and never leaks tokens to stdout/stderr", async () => {
    const envToken = "env_mcp_token_abcdef0123456789";

    // P2-3: timingSafeTokenEqual must never treat empty strings as equal.
    expect(timingSafeTokenEqual("", "")).toBe(false);
    expect(timingSafeTokenEqual("", envToken)).toBe(false);
    expect(timingSafeTokenEqual(envToken, "")).toBe(false);
    expect(timingSafeTokenEqual(envToken, envToken)).toBe(true);

    expect(
      resolveHttpAuthToken("flag_token_123456", {
        TEAMHUB_MCP_AUTH_TOKEN: envToken,
      }),
    ).toEqual({
      token: "flag_token_123456",
      source: "flag",
    });
    expect(
      resolveHttpAuthToken(undefined, { TEAMHUB_MCP_AUTH_TOKEN: envToken }),
    ).toEqual({
      token: envToken,
      source: "env",
    });

    // Missing or weak tokens fail closed everywhere.
    expect(() => resolveHttpAuthToken(undefined, {})).toThrow(
      /TEAMHUB_MCP_AUTH_TOKEN/u,
    );
    expect(() =>
      resolveHttpAuthToken(undefined, { TEAMHUB_MCP_AUTH_TOKEN: "   " }),
    ).toThrow(/TEAMHUB_MCP_AUTH_TOKEN/u);
    expect(() => resolveHttpAuthToken("short", {})).toThrow(/8 to 512/u);
    expect(() => resolveHttpAuthToken("", {})).toThrow(/8 to 512/u);

    const dummyServer = createMcpServer({
      cwd: "/",
      env: {},
      fetch: async () => {
        throw new Error("Should not call fetch");
      },
      readOnly: true,
    });
    for (const badToken of ["", "short", "has space token"]) {
      await expect(
        startMcpHttpServer(
          (raw, opts) => dummyServer.handleHttpRawJson(raw, opts),
          {
            host: "127.0.0.1",
            port: 0,
            authToken: badToken,
            readOnly: true,
          },
        ),
      ).rejects.toThrow(/authToken/u);
    }

    // CLI HTTP startup without --auth-token or TEAMHUB_MCP_AUTH_TOKEN fails fast with exit 2.
    const missingStdout: string[] = [];
    const missingStderr: string[] = [];
    const missingExit = await runCli(
      [
        "mcp",
        "serve",
        "--transport",
        "http",
        "--host",
        "127.0.0.1",
        "--port",
        "0",
        "--json",
      ],
      {
        cwd: "/",
        env: {},
        fetch: async () => {
          throw new Error("Should not call fetch");
        },
        stdout: (chunk) => {
          missingStdout.push(chunk);
        },
        stderr: (chunk) => {
          missingStderr.push(chunk);
        },
      },
    );
    expect(missingExit).toBe(2);
    expect(missingStdout.join("")).toBe("");
    const missingErr = JSON.parse(missingStderr.join("")) as {
      error: { code: string; next_action: string; message: string };
    };
    expect(missingErr.error.next_action).toBe("fix_arguments");
    expect(missingErr.error.message).toContain("TEAMHUB_MCP_AUTH_TOKEN");

    // Verify CLI HTTP startup writes bound URL to stderr only and leaks zero tokens.
    const controller = new AbortController();
    const stdout: string[] = [];
    const stderr: string[] = [];
    const servePromise = runCli(
      [
        "mcp",
        "serve",
        "--transport",
        "http",
        "--host",
        "127.0.0.1",
        "--port",
        "0",
        "--read-only",
      ],
      {
        cwd: "/",
        env: {
          TEAMHUB_MCP_AUTH_TOKEN: envToken,
          TEAMHUB_TOKEN: "th_agent_do_not_leak_me_12345",
        },
        fetch: async () => {
          throw new Error("Should not call fetch");
        },
        stdout: (chunk) => {
          stdout.push(chunk);
        },
        stderr: (chunk) => {
          stderr.push(chunk);
          if (chunk.includes("listening on http://127.0.0.1:")) {
            controller.abort();
          }
        },
        signal: controller.signal,
      },
    );

    const exitCode = await servePromise;
    expect(exitCode).toBe(0);
    expect(stdout.join("")).toBe("");
    const stderrText = stderr.join("");
    expect(stderrText).toMatch(/http:\/\/127\.0\.0\.1:\d+\/mcp/u);
    expect(stderrText).not.toContain(envToken);
    expect(stderrText).not.toContain("th_agent_do_not_leak_me_12345");
  });

  it("exits cleanly with code 0 and empty stderr when stdio is aborted while idle or on real child-process SIGINT", async () => {
    // 1. In-process idle PassThrough stdin aborted via AbortController unblocks immediately.
    const idleStdin = new PassThrough();
    const abortCtrl = new AbortController();
    const stdout: string[] = [];
    const stderr: string[] = [];

    const runPromise = runCli(["mcp", "serve", "--transport", "stdio"], {
      cwd: "/",
      env: {},
      fetch: async () => {
        throw new Error("idle stdio must not call fetch");
      },
      stdin: idleStdin,
      stdout: (chunk) => {
        stdout.push(chunk);
      },
      stderr: (chunk) => {
        stderr.push(chunk);
      },
      signal: abortCtrl.signal,
    });

    // Wait briefly so the transport is suspended awaiting stdin, then abort.
    await new Promise((resolve) => setTimeout(resolve, 25));
    abortCtrl.abort();

    const code = await runPromise;
    expect(code).toBe(0);
    expect(stderr.join("")).toBe("");
    idleStdin.destroy();

    // 2. Real child process receiving SIGINT while idle on stdin exits 0 with empty stderr.
    const mainPath = fileURLToPath(new URL("../main.ts", import.meta.url));
    const child = spawn(
      process.execPath,
      [
        "--import",
        import.meta.resolve("tsx"),
        mainPath,
        "mcp",
        "serve",
        "--transport",
        "stdio",
      ],
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: { PATH: process.env.PATH },
      },
    );

    let childStdout = "";
    let childStderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      childStdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      childStderr += chunk.toString("utf8");
    });

    const ready = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("Timed out waiting for initialize response")),
        10_000,
      );
      child.stdout.on("data", () => {
        if (childStdout.includes("\n")) {
          clearTimeout(timeout);
          resolve();
        }
      });
      child.once("exit", (exitCode) => {
        clearTimeout(timeout);
        reject(
          new Error(`Child exited early with ${exitCode}: ${childStderr}`),
        );
      });
    });

    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26" },
      }) + "\n",
    );
    await ready;

    const exited = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolve) => {
      child.once("exit", (exitCode, sig) =>
        resolve({ code: exitCode, signal: sig }),
      );
    });
    child.kill("SIGINT");
    const outcome = await exited;
    expect(outcome.signal).toBeNull();
    expect(outcome.code).toBe(0);
    expect(childStderr).toBe("");
  }, 15_000);

  it("cancels in-flight wait approval immediately on HTTP client disconnect and server shutdown with zero trailing polls", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "teamhub-mcp-cancel-cwd-"));
    const cfgDir = mkdtempSync(path.join(tmpdir(), "teamhub-mcp-cancel-cfg-"));
    tempRoots.push(cwd, cfgDir);
    const env = writeCliConfig(cfgDir, {
      url: "https://teamhub.test",
      token: "th_agent_mcp_cancel_token_123456",
      scope: { kind: "room", id: "room_one" },
    });

    let pollCount = 0;
    let firstPollSeen: (() => void) | undefined;
    let firstPollPromise = new Promise<void>((resolve) => {
      firstPollSeen = resolve;
    });

    const fetcher = vi.fn<typeof fetch>(async () => {
      pollCount += 1;
      firstPollSeen?.();
      return Response.json({
        request_id: "dec_cancel_1",
        action: "room.delete",
        status: "pending",
        created_at: "2026-12-27T07:00:00Z",
        expires_at: "2026-12-27T08:00:00Z",
        execution_status: "pending",
      });
    });

    const authToken = "cancel_test_bearer_token_0123456789";
    const serverAbort = new AbortController();
    const mcp = createMcpServer({
      cwd,
      env,
      fetch: fetcher,
      readOnly: true,
      signal: serverAbort.signal,
    });
    const running = await startMcpHttpServer(
      (raw, opts) => mcp.handleHttpRawJson(raw, opts),
      {
        host: "127.0.0.1",
        port: 0,
        authToken,
        readOnly: true,
        signal: serverAbort.signal,
      },
    );

    try {
      // Case A: HTTP client disconnects mid-poll -> cancels wait approval immediately.
      const clientAbort = new AbortController();
      const waitReqBody = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "invoke_capability",
          arguments: {
            command: "wait approval",
            args: ["dec_cancel_1", "--timeout", "30m", "--interval", "500ms"],
          },
        },
      });
      const pendingFetch = fetch(running.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${authToken}`,
        },
        body: waitReqBody,
        signal: clientAbort.signal,
      }).catch(() => undefined);

      await firstPollPromise;
      clientAbort.abort();
      await pendingFetch;

      const pollsAfterDisconnect = pollCount;
      // Wait > 1 poll interval to verify ZERO trailing polls fire after disconnect.
      await new Promise((resolve) => setTimeout(resolve, 700));
      expect(pollCount).toBe(pollsAfterDisconnect);

      // Case B: Server shutdown cancels an in-flight wait approval immediately.
      firstPollPromise = new Promise<void>((resolve) => {
        firstPollSeen = resolve;
      });
      const secondReq = fetch(running.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${authToken}`,
        },
        body: waitReqBody,
      }).catch(() => undefined);

      await firstPollPromise;
      const closeStarted = Date.now();
      await running.close();
      await secondReq;
      const closeElapsedMs = Date.now() - closeStarted;
      expect(closeElapsedMs).toBeLessThan(1_000);

      const pollsAfterClose = pollCount;
      await new Promise((resolve) => setTimeout(resolve, 700));
      expect(pollCount).toBe(pollsAfterClose);
    } finally {
      await running.close();
    }
  }, 15_000);

  it("cancels in-flight wait approval immediately on stdio shutdown with exit 0 and zero trailing polls", async () => {
    const cwd = mkdtempSync(
      path.join(tmpdir(), "teamhub-mcp-stdio-cancel-cwd-"),
    );
    const cfgDir = mkdtempSync(
      path.join(tmpdir(), "teamhub-mcp-stdio-cancel-cfg-"),
    );
    tempRoots.push(cwd, cfgDir);
    const env = writeCliConfig(cfgDir, {
      url: "https://teamhub.test",
      token: "th_agent_mcp_stdio_cancel_123456",
      scope: { kind: "room", id: "room_one" },
    });

    let pollCount = 0;
    let firstPollSeen: (() => void) | undefined;
    const firstPollPromise = new Promise<void>((resolve) => {
      firstPollSeen = resolve;
    });

    const fetcher = vi.fn<typeof fetch>(async () => {
      pollCount += 1;
      firstPollSeen?.();
      return Response.json({
        request_id: "dec_stdio_1",
        action: "room.delete",
        status: "pending",
        created_at: "2026-12-27T07:00:00Z",
        expires_at: "2026-12-27T08:00:00Z",
        execution_status: "pending",
      });
    });

    const stdin = new PassThrough();
    const abortCtrl = new AbortController();
    const stderr: string[] = [];

    const runPromise = runCli(["mcp", "serve", "--transport", "stdio"], {
      cwd,
      env,
      fetch: fetcher,
      stdin,
      stdout: () => {},
      stderr: (chunk) => {
        stderr.push(chunk);
      },
      signal: abortCtrl.signal,
    });

    stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "invoke_capability",
          arguments: {
            command: "wait approval",
            args: ["dec_stdio_1", "--timeout", "30m", "--interval", "500ms"],
          },
        },
      }) + "\n",
    );

    await firstPollPromise;
    const abortStarted = Date.now();
    abortCtrl.abort();
    const exitCode = await runPromise;
    const abortElapsedMs = Date.now() - abortStarted;

    expect(exitCode).toBe(0);
    expect(stderr.join("")).toBe("");
    expect(abortElapsedMs).toBeLessThan(1_000);

    const pollsAfterAbort = pollCount;
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(pollCount).toBe(pollsAfterAbort);
    stdin.destroy();
  }, 15_000);
});
