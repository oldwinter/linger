import { describe, expect, it } from "vitest";

import {
  buildAbsoluteShareUrl,
  normalizeWikiGardenPublishApprovals,
  normalizeWikiGardenSnapshots,
  sanitizeWikiSharePath,
} from "./wiki-share-url";

describe("sanitizeWikiSharePath", () => {
  it("accepts same-origin single-slash relative paths", () => {
    expect(
      sanitizeWikiSharePath("/garden/s/snap-demo-01", "http://127.0.0.1:4179"),
    ).toBe("/garden/s/snap-demo-01");
    expect(
      sanitizeWikiSharePath(
        "  /s/garden/token_abc?view=full#top  ",
        "https://app.example.com",
      ),
    ).toBe("/s/garden/token_abc?view=full#top");
  });

  it("accepts credential-free https URLs", () => {
    expect(sanitizeWikiSharePath("https://garden.example.com/s/snap-01")).toBe(
      "https://garden.example.com/s/snap-01",
    );
    expect(
      sanitizeWikiSharePath("https://garden.example.com:8443/s/1?a=1#frag"),
    ).toBe("https://garden.example.com:8443/s/1?a=1#frag");
  });

  it.each([
    ["data URI", "data:text/html,<script>alert(1)</script>"],
    ["javascript URI", "javascript:alert(1)"],
    ["trimmed javascript URI", "   javascript:alert(1)   "],
    ["tab-obfuscated javascript URI", "java\tscript:alert(1)"],
    ["file URI", "file:///etc/passwd"],
    ["plain http URL", "http://evil.example/phish"],
    ["protocol-relative URL", "//evil.example/phish"],
    ["triple-slash protocol-relative URL", "///evil.example/phish"],
    ["backslash protocol-relative URL", "/\\evil.example"],
    ["dot-segment double-slash bypass", "/..//evil.example/phish"],
    ["blob URI", "blob:https://example.com/123"],
    ["vbscript URI", "vbscript:msgbox(1)"],
    ["relative path without leading slash", "garden/s/snap-demo-01"],
    ["https URL with username and password", "https://u:p@example.com/s/1"],
    ["https URL with username", "https://user@example.com/s/1"],
    ["https URL with empty userinfo", "https://@example.com/s/1"],
    ["https URL with backslash", "https://example.com\\phish"],
    ["newline control char", "/garden/s/abc\nHeader: evil"],
    ["carriage return control char", "/garden/s/abc\rHeader: evil"],
    ["NUL control char", "\u0000/garden/s/abc"],
    ["DEL control char", "/garden/s/abc\u007f"],
    ["C1 control char", "/garden/s/abc\u0085"],
    ["C1 control char upper bound", "/garden/s/abc\u009f"],
    ["empty string", ""],
    ["whitespace only", "   "],
  ])("rejects unsafe share_path: %s", (_label, payload) => {
    expect(sanitizeWikiSharePath(payload, "http://127.0.0.1:4179")).toBeNull();
  });

  it("rejects non-string values", () => {
    expect(sanitizeWikiSharePath(undefined)).toBeNull();
    expect(sanitizeWikiSharePath(null)).toBeNull();
    expect(sanitizeWikiSharePath(42)).toBeNull();
    expect(sanitizeWikiSharePath({})).toBeNull();
  });
});

describe("buildAbsoluteShareUrl", () => {
  it("resolves validated relative paths against a valid origin", () => {
    expect(
      buildAbsoluteShareUrl("/garden/s/snap-demo-01", "http://127.0.0.1:4179"),
    ).toBe("http://127.0.0.1:4179/garden/s/snap-demo-01");
  });

  it("preserves validated https URLs directly", () => {
    expect(
      buildAbsoluteShareUrl(
        "https://garden.example.com/s/snap-01",
        "http://127.0.0.1:4179",
      ),
    ).toBe("https://garden.example.com/s/snap-01");
  });

  it("returns null for unsafe share paths instead of concatenating origin + raw", () => {
    expect(
      buildAbsoluteShareUrl(
        "data:text/html,<script>alert(1)</script>",
        "http://127.0.0.1:4179",
      ),
    ).toBeNull();
    expect(
      buildAbsoluteShareUrl("//evil.example/phish", "http://127.0.0.1:4179"),
    ).toBeNull();
    expect(
      buildAbsoluteShareUrl("/\\evil.example", "http://127.0.0.1:4179"),
    ).toBeNull();
  });

  it("returns null when an explicit origin is invalid", () => {
    expect(
      buildAbsoluteShareUrl("/garden/s/snap-demo-01", "javascript:alert(1)"),
    ).toBeNull();
    expect(buildAbsoluteShareUrl("/garden/s/snap-demo-01", "null")).toBeNull();
    expect(buildAbsoluteShareUrl("/garden/s/snap-demo-01", "")).toBeNull();
  });
});

describe("normalizeWikiGardenPublishApprovals", () => {
  it("filters malformed entries and fills missing optional fields fail-closed", () => {
    const normalized = normalizeWikiGardenPublishApprovals([
      null,
      undefined,
      "bad",
      { title: "missing page_key" },
      { page_key: "   ", title: "blank page_key" },
      {
        page_key: "topics/alpha.md",
        document_id: "doc_1",
        title: "Alpha",
        eligible: true,
        publish_approved: true,
        allowlisted: true,
      },
      {
        page_key: "topics/alpha.md",
        title: "Duplicate should be dropped",
        eligible: true,
      },
      {
        page_key: "contacts/beta.md",
        collection: null,
        title: 123,
        eligible: "yes",
        publish_approved: "true",
      },
    ]);

    expect(normalized).toEqual([
      {
        allowlisted: true,
        collection: "",
        document_id: "doc_1",
        eligible: true,
        frontmatter_publish: false,
        page_key: "topics/alpha.md",
        publish_approved: true,
        slug: "",
        title: "Alpha",
        updated_at: "",
      },
      {
        allowlisted: false,
        collection: "",
        document_id: "",
        eligible: false,
        frontmatter_publish: false,
        page_key: "contacts/beta.md",
        publish_approved: false,
        slug: "",
        title: "",
        updated_at: "",
      },
    ]);
  });

  it("returns an empty array for non-array payloads", () => {
    expect(normalizeWikiGardenPublishApprovals(null)).toEqual([]);
    expect(normalizeWikiGardenPublishApprovals({})).toEqual([]);
  });
});

describe("normalizeWikiGardenSnapshots", () => {
  it("filters malformed entries and normalizes invalid counts", () => {
    const normalized = normalizeWikiGardenSnapshots([
      null,
      "invalid",
      { id: "", title: "missing id" },
      {
        id: "snap-1",
        title: "Release Notes",
        page_count: Number.NaN,
        guide_enabled: true,
        revoked: false,
        share_path: "/garden/s/snap-1",
        created_at: "2026-12-30T10:00:00Z",
      },
      { id: "snap-1", title: "duplicate" },
    ]);

    expect(normalized).toEqual([
      {
        created_at: "2026-12-30T10:00:00Z",
        description: "",
        guide_enabled: true,
        id: "snap-1",
        page_count: 0,
        revoked: false,
        share_path: "/garden/s/snap-1",
        title: "Release Notes",
        wiki_revision_id: "",
      },
    ]);
  });
});
