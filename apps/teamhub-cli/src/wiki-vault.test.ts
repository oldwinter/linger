import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  classifyVaultSyncPage,
  markdownLinksToObsidian,
  obsidianLinksToMarkdown,
  parseVaultMarkdown,
  renderVaultMarkdown,
  resolveSafeVaultPath,
  scanTextForPotentialSecrets,
  sha256Hex,
  validateVaultPageKey,
} from "./wiki-vault.js";

describe("wiki-vault Obsidian & frontmatter helpers", () => {
  it("converts relative Markdown links to Obsidian wikilinks and back while preserving code fences, inline code, images, and external URLs", () => {
    const source = [
      "# Architecture",
      "",
      "See [Alpha Project](../projects/alpha.md#roadmap) and [index](./index.md).",
      "Inline code `[Keep](../projects/alpha.md)` and external [Docs](https://example.org/docs.md).",
      "Private [Thread](teamhub://room/room_0123456789abcdef) and image ![Diagram](./diagram.png).",
      "",
      "```markdown",
      "Fenced [Example](../projects/alpha.md) and [[projects/alpha|Alpha]]",
      "```",
    ].join("\n");

    const obsidian = markdownLinksToObsidian(source, "topics/architecture.md");
    expect(obsidian).toContain("[[projects/alpha#roadmap|Alpha Project]]");
    expect(obsidian).toContain("[[topics/index]]");
    expect(obsidian).toContain("`[Keep](../projects/alpha.md)`");
    expect(obsidian).toContain("[Docs](https://example.org/docs.md)");
    expect(obsidian).toContain(
      "[Thread](teamhub://room/room_0123456789abcdef)",
    );
    expect(obsidian).toContain("![Diagram](./diagram.png)");
    expect(obsidian).toContain("Fenced [Example](../projects/alpha.md)");

    const roundTrip = obsidianLinksToMarkdown(
      obsidian,
      "topics/architecture.md",
    );
    expect(roundTrip).toContain(
      "[Alpha Project](../projects/alpha.md#roadmap)",
    );
    expect(roundTrip).toContain("[index](index.md)");
    expect(roundTrip).toContain(
      "Fenced [Example](../projects/alpha.md) and [[projects/alpha|Alpha]]",
    );
  });

  it("renders and parses YAML frontmatter metadata cleanly", () => {
    const raw =
      '# Local "AI" Guide\n\nBody referencing [Alpha Project](../projects/alpha.md) and [alpha](../projects/alpha.md).\n';
    const rendered = renderVaultMarkdown(
      {
        title: 'Local "AI" Guide',
        collection: "topics",
        page_key: "topics/local-ai.md",
        document_id: "document_1234567890ab",
        version_id: "version_1234567890ab",
        sha256: sha256Hex(raw),
        updated_at: "2026-12-06T12:00:00Z",
      },
      raw,
      true,
    );
    expect(rendered).toContain("[[projects/alpha|Alpha Project]]");
    expect(rendered).toContain("[[projects/alpha]]");

    const parsed = parseVaultMarkdown(rendered);
    expect(parsed.hasFrontmatter).toBe(true);
    expect(parsed.meta.title).toBe('Local "AI" Guide');
    expect(parsed.meta.page_key).toBe("topics/local-ai.md");
    expect(parsed.meta.document_id).toBe("document_1234567890ab");
    expect(parsed.meta.version_id).toBe("version_1234567890ab");
    expect(parsed.meta.tags).toEqual(["lingerx-wiki", "topics"]);
    expect(parsed.body).not.toContain("linger_page_key");
  });

  it("round-trips backslashes and escape sequences in YAML frontmatter without corrupting titles (#606)", () => {
    const titles = [
      "C:\\notes\\new-doc",
      'C:\\t\\r\\n"quoted"\\end',
      "line1\nline2\\nliteral",
      "trailing-backslash\\",
      "tab\tand\rcr",
    ];
    for (const title of titles) {
      const rendered = renderVaultMarkdown(
        {
          title,
          collection: "topics",
          page_key: "topics/escapes.md",
          document_id: "document_escape",
          version_id: "version_escape",
          sha256: sha256Hex("# Body\n"),
          tags: ["lingerx-wiki", title],
        },
        "# Body\n",
        false,
      );
      const parsed = parseVaultMarkdown(rendered);
      expect(parsed.hasFrontmatter).toBe(true);
      expect(parsed.meta.title).toBe(title);
      expect(parsed.meta.tags).toEqual(["lingerx-wiki", title]);
    }
  });

  it("rejects path traversal and malformed Wiki page keys", () => {
    expect(validateVaultPageKey("topics/adr-001.md")).toBe("topics/adr-001.md");
    for (const bad of [
      "",
      "/etc/passwd.md",
      "../escape.md",
      "topics/../../escape.md",
      "topics/./file.md",
      "topics\\windows.md",
      "topics/UPPER.md",
      "topics/not-markdown.txt",
      "topics/null\0.md",
    ]) {
      expect(() => validateVaultPageKey(bad)).toThrow();
    }
    const safe = resolveSafeVaultPath("/tmp/vault", "topics/adr-001.md");
    expect(safe).toBe(path.resolve("/tmp/vault", "topics", "adr-001.md"));
  });

  it("classifies 3-way sync states accurately without masking conflicts", () => {
    const manifest = {
      document_id: "doc_1",
      page_key: "topics/a.md",
      title: "A",
      collection: "topics",
      remote_version_id: "v1",
      remote_sha256: "aaa",
      local_file_sha256: "file_aaa",
      link_format: "markdown" as const,
      synced_at: "2026-12-06T00:00:00Z",
    };

    expect(
      classifyVaultSyncPage({
        remote: { version_id: "v1", sha256: "aaa" },
      }),
    ).toBe("export_new");
    expect(
      classifyVaultSyncPage({
        local: { fileSha256: "f1", canonicalSha256: "bbb" },
      }),
    ).toBe("pull_new");
    expect(
      classifyVaultSyncPage({
        remote: { version_id: "v1", sha256: "aaa" },
        local: { fileSha256: "f1", canonicalSha256: "bbb" },
      }),
    ).toBe("conflict");
    expect(
      classifyVaultSyncPage({
        manifest,
        remote: { version_id: "v1", sha256: "aaa" },
        local: { fileSha256: "file_aaa", canonicalSha256: "aaa" },
      }),
    ).toBe("unchanged");
    expect(
      classifyVaultSyncPage({
        manifest,
        remote: { version_id: "v2", sha256: "rrr" },
        local: { fileSha256: "file_aaa", canonicalSha256: "aaa" },
      }),
    ).toBe("export_update");
    expect(
      classifyVaultSyncPage({
        manifest,
        remote: { version_id: "v1", sha256: "aaa" },
        local: { fileSha256: "file_lll", canonicalSha256: "lll" },
      }),
    ).toBe("pull_update");
    expect(
      classifyVaultSyncPage({
        manifest,
        remote: { version_id: "v2", sha256: "rrr" },
        local: { fileSha256: "file_lll", canonicalSha256: "lll" },
      }),
    ).toBe("conflict");
    expect(
      classifyVaultSyncPage({
        manifest,
        local: { fileSha256: "file_lll", canonicalSha256: "lll" },
      }),
    ).toBe("conflict");
  });

  it("detects leaked credentials client-side without ever returning raw secret values", () => {
    const fakeKey = "sk" + "-proj-" + "Ab3d9Z".repeat(5);
    const fakeCtx = "cli" + "_ctx_" + "xY9z0A".repeat(7);
    const fakeGh = "ghp" + "_" + "aB1cD2eF3gH4iJ5kL6mN7oP8";
    const fakeAgent = "th" + "_agent_" + "K9mN8pQ7rS6tU5vW4xY3";
    const fakeDbUrl =
      "postgres://" + "admin:" + "syntheticPass99" + "@10.0.1.5:5432/prod";
    const findings = scanTextForPotentialSecrets(
      "topics/notes.md",
      `# Notes\nkey=${fakeKey}\nctx=${fakeCtx}\ngh=${fakeGh}\nagent=${fakeAgent}\ndb=${fakeDbUrl}\n`,
    );
    expect(findings.length).toBeGreaterThanOrEqual(5);
    const serialized = JSON.stringify(findings);
    expect(serialized).not.toContain(fakeKey);
    expect(serialized).not.toContain(fakeCtx);
    expect(serialized).not.toContain(fakeGh);
    expect(serialized).not.toContain(fakeAgent);
    expect(serialized).not.toContain("syntheticPass99");
  });
});
