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
      { message: "Looks safe", name: "TypeError" },
      { message: "Looks safe", name: "ReferenceError" },
      { message: "Looks safe", name: "SyntaxError" },
      { message: "Looks safe", name: "RangeError" },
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

  it("preserves clean legitimate user-facing domain messages from Error, TeamHubError, and plain objects", () => {
    const safeMessages = [
      "Invalid current password",
      "Skill already installed",
      "Email already in use",
      "Skill binding version conflict.",
      "Previous Revision is unavailable.",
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
});
