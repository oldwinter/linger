// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import {
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";

import { WikiGardenExportDialog } from "./wiki-garden-export-dialog";

function renderDialog(runtime: TestTeamHubRuntime) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const onClose = vi.fn();

  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <WikiGardenExportDialog
          documentId="document_wiki_1"
          onClose={onClose}
          tenantId="tenant_1"
          title="Hybrid Search ADR"
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { onClose };
}

describe("WikiGardenExportDialog", () => {
  it("renders verified scan result, itemized redactions, diff preview, and re-scans on option change", async () => {
    const runtime = createTestTeamHubRuntime();
    const seenBodies: Array<{ link_format?: string }> = [];
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-wiki/garden-export",
      async ({ request }) => {
        const body = (await request.json()) as { link_format?: string };
        seenBodies.push(body);
        const link =
          body.link_format === "obsidian"
            ? "[[architecture|Architecture]]"
            : "[Architecture](./architecture.md)";
        return {
          blocked: false,
          pages: [
            {
              document_id: "document_wiki_1",
              page_key: "topics/hybrid-search.md",
              slug: "hybrid-search",
              title: "Hybrid Search ADR",
              collection: "topics",
              updated_at: "2026-12-06T12:00:00Z",
              original_markdown:
                "# Hybrid Search ADR\n\nReach alice@corp.io and see [Architecture](./architecture.md).\n",
              sanitized_markdown: `---\ntitle: "Hybrid Search ADR"\nsanitized: true\n---\n\n# Hybrid Search ADR\n\nReach [redacted-email] and see ${link}.\n`,
              redactions: [
                {
                  kind: "personal_emails",
                  count: 1,
                  description: "Redacted personal email addresses",
                },
                {
                  kind: "teamhub_links",
                  count: 2,
                  description: "Stripped internal teamhub:// private links",
                },
              ],
            },
          ],
        };
      },
    );

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    renderDialog(runtime);

    await screen.findByText("Secret scan passed");
    expect(screen.getByText("3 private references stripped")).toBeTruthy();
    expect(
      screen.getByText("Redacted personal email addresses (1)"),
    ).toBeTruthy();

    // Switch to Obsidian link format -> triggers authoritative re-scan
    fireEvent.click(
      screen.getByRole("button", { name: "Obsidian ([[slug]])" }),
    );
    await waitFor(() => {
      expect(seenBodies).toHaveLength(2);
    });
    expect(seenBodies[1]?.link_format).toBe("obsidian");

    // Switch to Public Markdown preview and copy
    fireEvent.click(screen.getByRole("button", { name: "Public Markdown" }));
    await screen.findByText(/\[\[architecture\|Architecture\]\]/);

    fireEvent.click(
      screen.getByRole("button", { name: "Copy sanitized Markdown" }),
    );
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
    });
    expect(writeText.mock.calls[0]?.[0]).toContain("[redacted-email]");
    expect(writeText.mock.calls[0]?.[0]).not.toContain("alice@corp.io");
  });

  it("hard-blocks export on HTTP 422 secret scan without offering copy or download", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-wiki/garden-export",
      () =>
        new Response(
          JSON.stringify({
            blocked: true,
            code: "SECRET_SCAN_BLOCKED",
            message: "Export blocked: detected 1 potential secret finding(s).",
            findings: [
              {
                file: "topics/hybrid-search.md",
                line: 7,
                column: 12,
                rule: "openai_api_key",
                severity: "critical",
                masked_location:
                  "topics/hybrid-search.md:7:12 [redacted 38 chars]",
              },
            ],
          }),
          {
            status: 422,
            headers: { "content-type": "application/json" },
          },
        ),
    );

    renderDialog(runtime);

    await screen.findByText("Export blocked: potential secrets detected");
    expect(
      screen.getByText("topics/hybrid-search.md:7:12 [redacted 38 chars]"),
    ).toBeTruthy();
    expect(screen.getByText(/Critical · OpenAI API key/)).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Copy sanitized Markdown" }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: "Download .md" })).toBeNull();
  });

  it("shows a recoverable error banner when scanning fails unexpectedly", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-wiki/garden-export",
      () =>
        new Response(
          JSON.stringify({
            error: { code: "SERVICE_UNAVAILABLE", message: "Storage offline" },
          }),
          {
            status: 503,
            headers: { "content-type": "application/json" },
          },
        ),
    );

    renderDialog(runtime);

    await screen.findByText(
      "Could not prepare Knowledge Garden export right now.",
    );
    expect(screen.getByRole("button", { name: "Re-scan" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Download .md" })).toBeNull();
  });

  it("localizes redactions, 422 secret findings, and touch targets in zh-CN", async () => {
    await setLanguage("zh-CN");
    try {
      const runtime = createTestTeamHubRuntime();
      let blocked = false;
      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/personal-wiki/garden-export",
        () => {
          if (blocked) {
            return new Response(
              JSON.stringify({
                blocked: true,
                code: "SECRET_SCAN_BLOCKED",
                message: "Blocked",
                findings: [
                  {
                    file: "topics/hybrid-search.md",
                    line: 14,
                    column: 9,
                    rule: "PRIVATE_KEY_BLOCK",
                    severity: "CRITICAL",
                    masked_location:
                      "topics/hybrid-search.md:14:9 [redacted 51 chars]",
                  },
                ],
              }),
              {
                status: 422,
                headers: { "content-type": "application/json" },
              },
            );
          }
          return {
            blocked: false,
            pages: [
              {
                document_id: "document_wiki_1",
                page_key: "topics/hybrid-search.md",
                slug: "hybrid-search",
                title: "Hybrid Search ADR",
                collection: "topics",
                updated_at: "2026-12-06T12:00:00Z",
                original_markdown: "# A\n\nalice@corp.io\n",
                sanitized_markdown: "# A\n\n[redacted-email]\n",
                redactions: [
                  {
                    kind: "personal_emails",
                    count: 2,
                    description: "Redacted personal email addresses",
                  },
                  {
                    kind: "unknown_future_kind",
                    count: 1,
                    description: "Custom server redaction",
                  },
                ],
              },
            ],
          };
        },
      );

      renderDialog(runtime);
      await screen.findByText(zhCN.wikiLiving.gardenSafeBadge);
      expect(
        screen.getByText(
          `${zhCN.wikiLiving.gardenRedactionPersonalEmails} (2)`,
        ),
      ).toBeTruthy();
      expect(screen.getByText("Custom server redaction (1)")).toBeTruthy();

      const obsidianBtn = screen.getByRole("button", {
        name: zhCN.wikiLiving.gardenLinkFormatObsidian,
      });
      expect(obsidianBtn.className).toContain("min-h-9");
      expect(obsidianBtn.className).toContain("sm:min-h-8");

      const frontmatterCheckbox = screen.getByRole("checkbox", {
        name: zhCN.wikiLiving.gardenIncludeFrontmatter,
      });
      expect(frontmatterCheckbox.className).toContain("sr-only");

      // Re-scan into 422 blocked state and check localized severity, rule, and masked count
      blocked = true;
      fireEvent.click(
        screen.getByRole("button", { name: zhCN.wikiLiving.gardenRetryScan }),
      );
      await screen.findByText(zhCN.wikiLiving.gardenBlockedTitle);
      expect(
        screen.getByText(
          `${zhCN.wikiLiving.gardenSeverityCritical} · ${zhCN.wikiLiving.gardenRulePrivateKey}`,
        ),
      ).toBeTruthy();
      expect(
        screen.getByText(
          `topics/hybrid-search.md:14:9 ${zhCN.wikiLiving.gardenMaskedChars.replace("{count}", "51")}`,
        ),
      ).toBeTruthy();
    } finally {
      resetLanguageForTest();
    }
  });

  it("handles null redactions, null slug, and null markdown without throwing on render or download (#607)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-wiki/garden-export",
      () => ({
        blocked: false,
        pages: [
          {
            document_id: "doc-wiki-nulls",
            title: "Null Safe Page",
            slug: null,
            original_markdown: null,
            sanitized_markdown: null,
            redactions: null,
          },
        ],
      }),
    );

    const createObjectURL = vi.fn(() => "blob:null-safe-wiki");
    const revokeObjectURL = vi.fn();
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = revokeObjectURL;
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});

    try {
      renderDialog(runtime);
      expect(await screen.findByText("Secret scan passed")).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: /Download \.md/i }));
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      expect(clickSpy).toHaveBeenCalledTimes(1);
    } finally {
      clickSpy.mockRestore();
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });
});
