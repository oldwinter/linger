import { describe, expect, it } from "vitest";

import { TeamHubError } from "@/features/teamhub/teamhub-error";

import { formatSafeUiError, hasUnsafeErrorDetail } from "./safe-error-detail";

describe("formatSafeUiError", () => {
  const fallback = "Action could not be completed.";

  it("rejects all native JS runtime exception instances and cross-realm runtime error objects", () => {
    const nativeErrors: unknown[] = [
      new TypeError("Cannot read properties of null (reading 'avatar_image')"),
      new TypeError("Benign looking text inside TypeError"),
      new ReferenceError("item is not defined"),
      new SyntaxError("Unexpected token < in JSON at position 0"),
      new RangeError("Invalid array length"),
      new URIError("URI malformed"),
      new EvalError("eval failure"),
      new AggregateError([new Error("inner")], "Multiple errors"),
      new DOMException("The operation was aborted.", "AbortError"),
      new DOMException("Quota exceeded.", "QuotaExceededError"),
      new DOMException("Benign looking text inside DOMException"),
      { message: "Looks safe", name: "TypeError" },
      { message: "Looks safe", name: "ReferenceError" },
      { message: "Looks safe", name: "SyntaxError" },
      { message: "Looks safe", name: "RangeError" },
      { message: "Looks safe", name: "DOMException" },
    ];

    for (const error of nativeErrors) {
      expect(formatSafeUiError(error, fallback)).toBe(fallback);
    }
  });

  it("rejects empty, whitespace, and non-error inputs", () => {
    const emptyInputs: unknown[] = [
      null,
      undefined,
      "",
      "   ",
      42,
      {},
      { message: "" },
      { message: "   \t\n " },
      new Error(""),
      new Error("   "),
    ];

    for (const input of emptyInputs) {
      expect(formatSafeUiError(input, fallback)).toBe(fallback);
    }
  });

  it("rejects JS engine runtime messages across V8, WebKit, and SpiderMonkey", () => {
    const runtimeMessages = [
      "Cannot read properties of null (reading 'history_entry')",
      "Cannot read properties of undefined (reading 'binding_version')",
      "Cannot destructure property 'id' of 'value' as it is undefined.",
      "handler is not a function",
      "items is not iterable",
      "undefined is not an object (evaluating 'data.avatar_image')",
      "null is not an object (evaluating 'manifest.package_name')",
      'can\'t access property "id", content is null',
      "Converting circular structure to JSON",
      "Maximum call stack size exceeded",
      "Maximum call stack",
    ];

    for (const message of runtimeMessages) {
      expect(hasUnsafeErrorDetail(message), message).toBe(true);
      expect(formatSafeUiError(new Error(message), fallback), message).toBe(
        fallback,
      );
      expect(
        formatSafeUiError(
          new TeamHubError({ code: "INTERNAL", message, status: 500 }),
          fallback,
        ),
        message,
      ).toBe(fallback);
    }
  });

  it("rejects errno codes, host paths, sockets, Windows paths, stack frames, and SQL internals", () => {
    const unsafeMessages = [
      "ENOENT: open /var/run/secret.sock",
      "ENOENT: no such file or directory, open '/var/folders/xx/synthetic-sandbox/daemon.sock' at connectLocalSocket (/app/internal/ipc.js:142:11)",
      "at connectLocalSocket (/app/internal/ipc.js:142:11)",
      "at async connectLocalSocket (ipc.js:142:11)",
      "Socket error on /var/folders/xx/synthetic-sandbox/daemon.sock",
      "EACCES: permission denied, open '/etc/shadow'",
      "EPERM: operation not permitted",
      "connect ECONNREFUSED 127.0.0.1:5432",
      "Failed to read C:\\Users\\admin\\AppData\\secret.key",
      "Failed at handler (/srv/app/server.js:42:13)",
      'pq: relation "users" does not exist (SQLSTATE 42P01)',
      'ERROR: duplicate key value violates unique constraint "accounts_email_key"',
      "SQLITE_BUSY: database is locked",
    ];

    for (const message of unsafeMessages) {
      expect(hasUnsafeErrorDetail(message), message).toBe(true);
      expect(
        formatSafeUiError(
          new TeamHubError({
            code: "STORAGE_UNAVAILABLE",
            message,
            status: 500,
          }),
          fallback,
        ),
        message,
      ).toBe(fallback);
      expect(formatSafeUiError({ message }, fallback), message).toBe(fallback);
    }
  });

  it("rejects loopback and private network URLs, credential headers/tokens, and bare syscall or POSIX net errors", () => {
    const unsafeMessages = [
      'Post "http://127.0.0.1:9400/rpc": context deadline exceeded',
      'Get "http://[::1]:8080/health": EOF',
      'Post "https://localhost:3000/v0/internal": context canceled',
      'Get "http://0.0.0.0:8080/readyz": EOF',
      'Post "http://10.0.1.5:5432/query": failed',
      'Get "http://192.168.1.42:9000/rpc": timeout',
      'Post "http://172.16.0.1/metrics": failed',
      'Post "http://172.31.255.254:8080/rpc": failed',
      "ws://127.0.0.1:7880/rtc disconnected",
      "Upstream auth failed: Authorization: Bearer sk-ant-api03-secret123456789",
      "Request failed: Proxy-Authorization: Basic dXNlcjpwYXNz",
      "Header X-Api-Key: secret_key_987654 rejected",
      "Cookie: sid=secret-session-cookie-123",
      "Set-Cookie: session=abc123; HttpOnly",
      "Upstream token Bearer ghp_secretExampleToken123456 expired",
      "syscall open failed: connect: connection refused",
      "syscall: 'connect'",
      "syscall connect",
      "syscall read",
      "errno: -111, syscall: 'connect'",
      '{"errno": -111, "syscall": "connect"}',
      "connect ECONNREFUSED",
      "connect: connection refused",
      "connect: connection reset by peer",
      "dial tcp 10.0.0.1:5432: i/o timeout",
      "Dial Unix /tmp/daemon.sock: failed",
      "syscall.ECONNREFUSED",
    ];

    for (const message of unsafeMessages) {
      expect(hasUnsafeErrorDetail(message), message).toBe(true);
      expect(
        formatSafeUiError(
          new TeamHubError({
            code: "UPSTREAM_UNAVAILABLE",
            message,
            status: 502,
          }),
          fallback,
        ),
        message,
      ).toBe(fallback);
      expect(formatSafeUiError(new Error(message), fallback), message).toBe(
        fallback,
      );
      expect(formatSafeUiError({ message }, fallback), message).toBe(fallback);
    }
  });

  it("preserves clean legitimate user-facing domain messages from Error, TeamHubError, and plain objects", () => {
    const safeMessages = [
      "Invalid current password",
      "Invalid password",
      "\u5f53\u524d\u5bc6\u7801\u4e0d\u6b63\u786e",
      "Skill already installed",
      "Email already in use",
      "Skill binding version conflict.",
      "Previous Revision is unavailable.",
      "Connection refused by workspace policy",
      "External MCP server URLs must use https://.",
      "Bearer token is expired.",
      "The syscall failed",
      "The syscall timed out.",
      "Syscall policy rejected this request.",
      "Visit https://docs.example.com/setup for help.",
      "Upstream http://172.32.0.1/status returned 503",
    ];

    for (const message of safeMessages) {
      expect(hasUnsafeErrorDetail(message), message).toBe(false);
      expect(
        formatSafeUiError(
          new TeamHubError({ code: "CONFLICT", message, status: 409 }),
          fallback,
        ),
      ).toBe(message);
      expect(formatSafeUiError(new Error(`  ${message}  `), fallback)).toBe(
        message,
      );
      expect(formatSafeUiError({ message }, fallback)).toBe(message);
    }
  });

  it("redacts an unsafe serverMessage even when TeamHubError.message looks clean, and keeps a clean serverMessage", () => {
    expect(
      formatSafeUiError(
        new TeamHubError({
          code: "STORAGE_UNAVAILABLE",
          message: "The server is temporarily unavailable. Try again shortly.",
          serverMessage:
            "ENOENT: open '/var/folders/xx/synthetic-sandbox/daemon.sock'",
          status: 500,
        }),
        fallback,
      ),
    ).toBe(fallback);

    expect(
      formatSafeUiError(
        new TeamHubError({
          code: "CONFLICT",
          message: "This email was already sent.",
          serverMessage: "This email was already sent.",
          status: 409,
        }),
        fallback,
      ),
    ).toBe("This email was already sent.");
  });

  it("strips ANSI CSI/OSC sequences before matching and rejects userless/single-token URL credentials and Python tracebacks", () => {
    const bypassSamples = [
      "\u001b[31m/Users/qa_host/Library/Application Support/LingerX/tts-sidecar\u001b[0m",
      "\u001b[31m/tmp/linger-daemon/ipc\u001b[0m",
      "\u001b]8;;file:///etc/passwd\u0007/Users/qa_host/.lingerx/secret.key\u001b]8;;\u001b\\",
      "https://:sk_live_qa_synthetic_999@api.example.invalid/v1",
      "postgres://:qa_synthetic_pass@db.example.invalid:5432/prod",
      "https://tok_secret@host.example.invalid/path",
      'Traceback (most recent call last): File "loader.py", line 42, in load',
      'File "loader.py", line 42, in load',
    ];
    for (const sample of bypassSamples) {
      expect(hasUnsafeErrorDetail(sample), sample).toBe(true);
      expect(formatSafeUiError({ message: sample }, fallback), sample).toBe(
        fallback,
      );
    }

    // Benign text wrapped in ANSI must have ANSI escapes stripped before return.
    expect(
      formatSafeUiError(
        { message: "\u001b[31mRate limit reached.\u001b[0m" },
        fallback,
      ),
    ).toBe("Rate limit reached.");
  });

  it("rejects U+FFFD-corrupted C1 CSI sequences, valid C1 U+009B, syscall tails, and at <anonymous> without line:col", () => {
    const r2BypassSamples = [
      "\ufffd31m/Users/qa_host/secret\ufffdm",
      "\ufffd31m/etc/passwd",
      "\u009b31m/Users/qa_host/secret\u009bm",
      "err\ufffd31m/Users/qa_host/secret\ufffdm",
      "listen: connection refused",
      "stat: no such file or directory",
      "unlink: permission denied",
      "mkdir: file exists",
      "rename: not a directory",
      "at <anonymous> (eval)",
      "at <anonymous> ()",
      "at async <anonymous> (vm)",
    ];
    for (const sample of r2BypassSamples) {
      expect(hasUnsafeErrorDetail(sample), sample).toBe(true);
      expect(formatSafeUiError({ message: sample }, fallback), sample).toBe(
        fallback,
      );
    }
  });
});
