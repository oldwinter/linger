// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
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
    expect(screen.getByText(/openai_api_key/i)).toBeTruthy();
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
});
