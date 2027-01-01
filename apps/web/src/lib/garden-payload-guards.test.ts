import { describe, expect, it } from "vitest";

import {
  hasControlCharacters,
  isRejectedUrlInput,
  normalizePageRedactions,
  normalizeSecretFindings,
  sanitizeCompanionPublicUrl,
} from "./garden-payload-guards";

describe("sanitizeCompanionPublicUrl", () => {
  it("accepts credential-free explicit double-slash https URLs", () => {
    expect(
      sanitizeCompanionPublicUrl("https://garden.lingerx.example/g/ok"),
    ).toBe("https://garden.lingerx.example/g/ok");
    expect(
      sanitizeCompanionPublicUrl(
        "  https://garden.companion.example:8443/notes?view=1#top  ",
      ),
    ).toBe("https://garden.companion.example:8443/notes?view=1#top");
  });

  it.each([
    ["data URI", "data:text/html,<script>alert(1)</script>"],
    ["javascript URI", "javascript:alert(1)"],
    ["vbscript URI", "vbscript:msgbox(1)"],
    ["blob URI", "blob:https://garden.example/123"],
    ["file URI", "file:///etc/passwd"],
    ["plain http URL", "http://evil.example/phish"],
    ["protocol-relative URL", "//evil.example/phish"],
    ["backslash protocol-relative URL", "/\\evil.example/phish"],
    ["same-origin relative path", "/s/garden/snap-1"],
    ["WHATWG scheme without slashes", "https:evil.example/phish"],
    ["WHATWG single-slash authority", "https:/evil.example/phish"],
    ["WHATWG triple-slash authority", "https:///evil.example/phish"],
    ["WHATWG triple-slash with @", "https:///@evil.example/phish"],
    ["WHATWG scheme with @", "https:@evil.example/phish"],
    ["https with username and password", "https://u:p@evil.example/phish"],
    ["https with username", "https://user@evil.example/phish"],
    ["https with empty userinfo", "https://@evil.example/phish"],
    ["https with backslash", "https://good.example\\@evil.example/phish"],
    ["ASCII NUL control char", "https://garden.example/ok\u0000"],
    ["newline control char", "https://garden.example/ok\nHeader: evil"],
    ["tab control char", "https://gar\tden.example/ok"],
    ["DEL control char", "https://garden.example/ok\u007f"],
    ["C1 control char", "https://garden.example/ok\u0085"],
    ["empty string", ""],
    ["whitespace only", "   "],
  ])("rejects unsafe public_url: %s", (_label, payload) => {
    expect(sanitizeCompanionPublicUrl(payload)).toBeNull();
  });

  it("rejects non-string values without throwing", () => {
    expect(sanitizeCompanionPublicUrl(undefined)).toBeNull();
    expect(sanitizeCompanionPublicUrl(null)).toBeNull();
    expect(sanitizeCompanionPublicUrl(42)).toBeNull();
    expect(sanitizeCompanionPublicUrl(true)).toBeNull();
    expect(sanitizeCompanionPublicUrl({ nested: 1 })).toBeNull();
    expect(
      sanitizeCompanionPublicUrl(["https://garden.example/g/1"]),
    ).toBeNull();
  });
});

describe("isRejectedUrlInput", () => {
  it("returns false for valid URLs and legitimately empty or omitted values", () => {
    expect(
      isRejectedUrlInput(
        "https://garden.lingerx.example/g/ok",
        "https://garden.lingerx.example/g/ok",
      ),
    ).toBe(false);
    expect(isRejectedUrlInput(undefined, null)).toBe(false);
    expect(isRejectedUrlInput(null, null)).toBe(false);
    expect(isRejectedUrlInput("", null)).toBe(false);
    expect(isRejectedUrlInput("   ", null)).toBe(false);
  });

  it("returns true for rejected non-empty strings, control chars, and non-string values", () => {
    expect(
      isRejectedUrlInput("data:text/html,<script>alert(1)</script>", null),
    ).toBe(true);
    expect(isRejectedUrlInput("\n", null)).toBe(true);
    expect(isRejectedUrlInput({ nested: 1 }, null)).toBe(true);
    expect(isRejectedUrlInput(123, null)).toBe(true);
  });
});

describe("hasControlCharacters", () => {
  it("detects C0, DEL, and C1 control codes", () => {
    expect(hasControlCharacters("clean/path")).toBe(false);
    expect(hasControlCharacters("\u0000")).toBe(true);
    expect(hasControlCharacters("\u001f")).toBe(true);
    expect(hasControlCharacters("\u007f")).toBe(true);
    expect(hasControlCharacters("\u009f")).toBe(true);
  });
});

describe("normalizeSecretFindings", () => {
  it("filters null/non-object entries and coerces malformed fields safely", () => {
    expect(normalizeSecretFindings(null)).toEqual([]);
    expect(normalizeSecretFindings("not-an-array")).toEqual([]);
    expect(
      normalizeSecretFindings([
        null,
        undefined,
        "bad",
        42,
        ["array"],
        { rule: 999, severity: 888, masked_location: 777 },
        {
          column: Number.NaN,
          file: { nested: 1 },
          line: -5,
          masked_location: { nested: 2 },
          rule: { nested: 3 },
          severity: null,
        },
        {
          column: 12,
          file: "topics/doc.md",
          line: 7,
          masked_location: "topics/doc.md:7:12 [redacted 38 chars]",
          rule: "openai_api_key",
          severity: "critical",
        },
      ]),
    ).toEqual([
      {
        column: 0,
        file: "",
        line: 0,
        masked_location: "777",
        rule: "999",
        severity: "888",
      },
      {
        column: 0,
        file: "",
        line: 0,
        masked_location: "redacted",
        rule: "unknown_rule",
        severity: "high",
      },
      {
        column: 12,
        file: "topics/doc.md",
        line: 7,
        masked_location: "topics/doc.md:7:12 [redacted 38 chars]",
        rule: "openai_api_key",
        severity: "critical",
      },
    ]);
  });
});

describe("normalizePageRedactions", () => {
  it("filters null/empty entries and coerces malformed redaction fields", () => {
    expect(normalizePageRedactions(null)).toEqual([]);
    expect(
      normalizePageRedactions([
        null,
        "bad",
        { kind: null, description: { nested: 1 }, count: "bad" },
        { kind: 123, description: null, count: 2.9 },
        {
          count: Number.NaN,
          description: "Custom server redaction",
          kind: null,
        },
        {
          count: 3,
          description: "Redacted emails",
          kind: "personal_emails",
        },
      ]),
    ).toEqual([
      { count: 2, description: "", kind: "123" },
      { count: 0, description: "Custom server redaction", kind: "" },
      {
        count: 3,
        description: "Redacted emails",
        kind: "personal_emails",
      },
    ]);
  });
});
