// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import uxA11yW2Zh from "@/i18n/locales/lingerx/ux-a11y-w2.zh-CN.json";
import zhCN from "@/i18n/locales/zh-CN.json";
import { defineGlobalProperty } from "@/test/global-properties";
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
    defineGlobalProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
      writable: true,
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
    const editLink = screen.getByRole("link", {
      name: /^Edit page with finding:/,
    });
    expect(editLink.getAttribute("href")).toBe(
      "/t/tenant_1/documents/document_wiki_1",
    );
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
      "Could not prepare Public Garden export right now.",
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
      expect(obsidianBtn.className).toContain("min-h-11");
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

  it("manages explicit fail-closed publish allowlist without pre-checking unapproved pages and locks private collections", async () => {
    const runtime = createTestTeamHubRuntime();
    let approved = false;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/garden-publish-approvals",
      () => ({
        items: [
          {
            page_key: "topics/hybrid-search.md",
            document_id: "doc_topic_1",
            slug: "hybrid-search",
            title: "Hybrid Search ADR",
            collection: "topics",
            eligible: true,
            publish_approved: approved,
            frontmatter_publish: false,
            allowlisted: approved,
            updated_at: "2026-12-09T08:00:00Z",
          },
          {
            page_key: "contacts/alice.md",
            document_id: "doc_contact_1",
            slug: "alice",
            title: "Alice Private",
            collection: "contacts",
            eligible: false,
            blocked_reason: "private_collection",
            publish_approved: false,
            frontmatter_publish: false,
            allowlisted: false,
            updated_at: "2026-12-09T08:00:00Z",
          },
        ],
      }),
    );

    const seenUpdates: unknown[] = [];
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/personal-wiki/garden-publish-approvals",
      async ({ request }) => {
        const body = (await request.json()) as {
          updates: Array<{ page_key: string; publish_approved: boolean }>;
        };
        seenUpdates.push(body);
        approved = Boolean(body.updates[0]?.publish_approved);
        return {
          items: [
            {
              page_key: "topics/hybrid-search.md",
              document_id: "doc_topic_1",
              slug: "hybrid-search",
              title: "Hybrid Search ADR",
              collection: "topics",
              eligible: true,
              publish_approved: approved,
              frontmatter_publish: false,
              allowlisted: approved,
              updated_at: "2026-12-09T08:00:00Z",
            },
            {
              page_key: "contacts/alice.md",
              document_id: "doc_contact_1",
              slug: "alice",
              title: "Alice Private",
              collection: "contacts",
              eligible: false,
              blocked_reason: "private_collection",
              publish_approved: false,
              frontmatter_publish: false,
              allowlisted: false,
              updated_at: "2026-12-09T08:00:00Z",
            },
          ],
        };
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <WikiGardenExportDialog
            initialSection="allowlist"
            onClose={vi.fn()}
            tenantId="tenant_1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const topicCheckbox = await screen.findByRole<HTMLInputElement>(
      "checkbox",
      {
        name: "Hybrid Search ADR",
      },
    );
    // Unapproved pages must NEVER be pre-checked.
    expect(topicCheckbox.checked).toBe(false);
    // Permanently private collection pages are locked and never offered as checkable inputs.
    expect(screen.getByText("Alice Private")).toBeTruthy();
    expect(screen.getByText("Locked private")).toBeTruthy();
    expect(
      screen.queryByRole("checkbox", { name: "Alice Private" }),
    ).toBeNull();

    fireEvent.click(topicCheckbox);
    await waitFor(() => {
      expect(seenUpdates).toHaveLength(1);
    });
    expect(seenUpdates[0]).toEqual({
      updates: [
        { page_key: "topics/hybrid-search.md", publish_approved: true },
      ],
    });
    await waitFor(() => {
      expect(topicCheckbox.checked).toBe(true);
    });
  });

  it("publishes immutable snapshot, shows one-time share link, handles 422 with edit link, and revokes snapshot", async () => {
    const runtime = createTestTeamHubRuntime();
    let blockNextPublish = true;
    const snapshots: Array<{
      id: string;
      title: string;
      description: string;
      wiki_revision_id: string;
      page_count: number;
      guide_enabled: boolean;
      revoked: boolean;
      created_at: string;
    }> = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/garden-publish-approvals",
      () => ({
        items: [
          {
            page_key: "topics/hybrid-search.md",
            document_id: "doc_topic_1",
            slug: "hybrid-search",
            title: "Hybrid Search ADR",
            collection: "topics",
            eligible: true,
            publish_approved: true,
            frontmatter_publish: false,
            allowlisted: true,
            updated_at: "2026-12-09T08:00:00Z",
          },
        ],
      }),
    );

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/garden-snapshots",
      () => ({ items: snapshots }),
    );

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-wiki/garden-snapshots",
      async ({ request }) => {
        const body = (await request.json()) as {
          title?: string;
          guide_enabled?: boolean;
        };
        if (blockNextPublish) {
          return new Response(
            JSON.stringify({
              blocked: true,
              code: "SECRET_SCAN_BLOCKED",
              message: "Blocked",
              findings: [
                {
                  file: "topics/hybrid-search.md",
                  line: 3,
                  column: 5,
                  rule: "github_token",
                  severity: "critical",
                  masked_location:
                    "topics/hybrid-search.md:3:5 [redacted 40 chars]",
                },
              ],
            }),
            {
              status: 422,
              headers: { "content-type": "application/json" },
            },
          );
        }
        const created = {
          id: "snap_created_1",
          title: body.title || "Public Garden",
          description: "",
          wiki_revision_id: "rev_1",
          page_count: 1,
          guide_enabled: Boolean(body.guide_enabled),
          revoked: false,
          created_at: "2026-12-09T08:00:00Z",
        };
        snapshots.splice(0, snapshots.length, created);
        return {
          ...created,
          token: `garden_share_${"B".repeat(43)}`,
          share_path: `/s/garden/garden_share_${"B".repeat(43)}`,
        };
      },
    );

    let deleteCalls = 0;
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/personal-wiki/garden-snapshots/{snapshotId}",
      () => {
        deleteCalls += 1;
        if (snapshots[0]) {
          snapshots[0] = { ...snapshots[0], revoked: true };
        }
        return new Response(null, { status: 204 });
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <WikiGardenExportDialog
            initialSection="snapshots"
            onClose={vi.fn()}
            tenantId="tenant_1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await screen.findByText("Pages included in next snapshot (1)");
    const guideCheckbox = screen.getByRole<HTMLInputElement>("checkbox", {
      name: /Enable read-only snapshot guide/i,
    });
    // Guide defaults strictly to OFF.
    expect(guideCheckbox.checked).toBe(false);

    // 1. Secret scan 422 blocks publishing and links directly to the offending Wiki page.
    fireEvent.click(
      screen.getByRole("button", { name: "Publish immutable snapshot" }),
    );
    await screen.findByText("Export blocked: potential secrets detected");
    const editLink = screen.getByRole("link", {
      name: /^Edit page with finding:/,
    });
    expect(editLink.getAttribute("href")).toBe(
      "/t/tenant_1/documents/doc_topic_1",
    );

    // 2. Clean publish succeeds and reveals one-time /s/garden/:token share link.
    blockNextPublish = false;
    fireEvent.click(guideCheckbox);
    fireEvent.click(
      screen.getByRole("button", { name: "Publish immutable snapshot" }),
    );
    await screen.findByText("Snapshot published");
    expect(screen.getByText(/\/s\/garden\/garden_share_B+/)).toBeTruthy();

    // 3. Revoke requires explicit 2-step confirmation before firing DELETE.
    const revokeBtn = await screen.findByRole("button", {
      name: /^Revoke snapshot:/,
    });
    fireEvent.click(revokeBtn);
    expect(deleteCalls).toBe(0);
    await screen.findByText("Revoking permanently invalidates this link.");
    const cancelBtn = screen.getByRole("button", {
      name: /^Cancel revoking snapshot:/,
    });
    fireEvent.click(cancelBtn);
    expect(deleteCalls).toBe(0);
    expect(
      screen.queryByText("Revoking permanently invalidates this link."),
    ).toBeNull();

    // Re-open confirmation and click Confirm revoke -> fires DELETE once.
    fireEvent.click(screen.getByRole("button", { name: /^Revoke snapshot:/ }));
    fireEvent.click(
      screen.getByRole("button", { name: /^Confirm revoke snapshot:/ }),
    );
    await screen.findByText("Revoked");
    expect(deleteCalls).toBe(1);
  });

  it("renders frontmatter-only publish: true pages as checked+disabled with explanation and edit link", async () => {
    const runtime = createTestTeamHubRuntime();
    const seenUpdates: unknown[] = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/garden-publish-approvals",
      () => ({
        items: [
          {
            page_key: "topics/frontmatter-only.md",
            document_id: "doc_fm_1",
            slug: "frontmatter-only",
            title: "Frontmatter Controlled Page",
            collection: "topics",
            eligible: true,
            publish_approved: false,
            frontmatter_publish: true,
            allowlisted: true,
            updated_at: "2026-12-09T08:00:00Z",
          },
        ],
      }),
    );

    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/personal-wiki/garden-publish-approvals",
      async ({ request }) => {
        seenUpdates.push(await request.json());
        return { items: [] };
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <WikiGardenExportDialog
            initialSection="allowlist"
            onClose={vi.fn()}
            tenantId="tenant_1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const fmCheckbox = await screen.findByRole<HTMLInputElement>("checkbox", {
      name: "Frontmatter Controlled Page",
    });
    // Never contradictory: checked + disabled when controlled by frontmatter publish: true.
    expect(fmCheckbox.checked).toBe(true);
    expect(fmCheckbox.disabled).toBe(true);
    expect(
      screen.getByText(
        "Controlled by document publish: true. Remove it from the page to unpublish.",
      ),
    ).toBeTruthy();
    const editLink = screen.getByRole("link", { name: /^Edit wiki page:/ });
    expect(editLink.getAttribute("href")).toBe(
      "/t/tenant_1/documents/doc_fm_1",
    );

    fireEvent.click(fmCheckbox);
    expect(seenUpdates).toHaveLength(0);
  });

  it("uses SPA navigation and closes dialog when clicking 422 Open Wiki page to edit inside Router", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-wiki/garden-export",
      () =>
        new Response(
          JSON.stringify({
            blocked: true,
            code: "SECRET_SCAN_BLOCKED",
            message: "Blocked",
            findings: [
              {
                file: "topics/hybrid-search.md",
                line: 2,
                column: 1,
                rule: "openai_api_key",
                severity: "critical",
                masked_location:
                  "topics/hybrid-search.md:2:1 [redacted 38 chars]",
              },
            ],
          }),
          {
            status: 422,
            headers: { "content-type": "application/json" },
          },
        ),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const onClose = vi.fn();

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/tenant_1/library/wiki"]}>
            <Routes>
              <Route
                element={
                  <WikiGardenExportDialog
                    documentId="document_wiki_1"
                    onClose={onClose}
                    tenantId="tenant_1"
                    title="Hybrid Search ADR"
                  />
                }
                path="/t/:tenantId/library/wiki"
              />
              <Route
                element={<div>Editing Wiki Document Target</div>}
                path="/t/:tenantId/documents/:documentId"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const editLink = await screen.findByRole("link", {
      name: /^Edit page with finding:/,
    });
    fireEvent.click(editLink);
    await screen.findByText("Editing Wiki Document Target");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("supports arrow, Home, and End keyboard navigation with roving tabIndex on section tabs", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-wiki/garden-export",
      () => ({
        blocked: false,
        pages: [
          {
            document_id: "document_wiki_1",
            page_key: "topics/hybrid-search.md",
            slug: "hybrid-search",
            title: "Hybrid Search ADR",
            collection: "topics",
            updated_at: "2026-12-06T12:00:00Z",
            original_markdown: "# Hybrid Search ADR\n",
            sanitized_markdown: "# Hybrid Search ADR\n",
            redactions: [],
          },
        ],
      }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/garden-publish-approvals",
      () => ({ items: [] }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/garden-snapshots",
      () => ({ items: [] }),
    );

    renderDialog(runtime);
    await screen.findByText("Secret scan passed");

    const previewTab = screen.getByRole("tab", { name: "Page export" });
    const allowlistTab = screen.getByRole("tab", { name: "Publish allowlist" });
    const snapshotsTab = screen.getByRole("tab", { name: "Public snapshots" });

    expect(previewTab).toHaveAttribute("aria-selected", "true");
    expect(previewTab).toHaveAttribute("tabindex", "0");
    expect(allowlistTab).toHaveAttribute("tabindex", "-1");
    expect(snapshotsTab).toHaveAttribute("tabindex", "-1");

    previewTab.focus();
    fireEvent.keyDown(previewTab, { key: "ArrowRight" });
    expect(allowlistTab).toHaveAttribute("aria-selected", "true");
    expect(allowlistTab).toHaveAttribute("tabindex", "0");
    expect(previewTab).toHaveAttribute("tabindex", "-1");
    expect(allowlistTab).toHaveFocus();

    fireEvent.keyDown(allowlistTab, { key: "ArrowRight" });
    expect(snapshotsTab).toHaveAttribute("aria-selected", "true");
    expect(snapshotsTab).toHaveAttribute("tabindex", "0");
    expect(snapshotsTab).toHaveFocus();

    fireEvent.keyDown(snapshotsTab, { key: "ArrowRight" });
    expect(previewTab).toHaveAttribute("aria-selected", "true");
    expect(previewTab).toHaveFocus();

    fireEvent.keyDown(previewTab, { key: "ArrowLeft" });
    expect(snapshotsTab).toHaveAttribute("aria-selected", "true");
    expect(snapshotsTab).toHaveFocus();

    fireEvent.keyDown(snapshotsTab, { key: "Home" });
    expect(previewTab).toHaveAttribute("aria-selected", "true");
    expect(previewTab).toHaveFocus();

    fireEvent.keyDown(previewTab, { key: "End" });
    expect(snapshotsTab).toHaveAttribute("aria-selected", "true");
    expect(snapshotsTab).toHaveFocus();
  });

  it("publishes hosted Public Garden to Companion and reuses 422 secret scan blocking alert", async () => {
    const runtime = createTestTeamHubRuntime();
    let blockHosted = true;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/garden-publish-approvals",
      () => ({
        items: [
          {
            page_key: "topics/hybrid-search.md",
            document_id: "doc_topic_1",
            slug: "hybrid-search",
            title: "Hybrid Search ADR",
            collection: "topics",
            eligible: true,
            publish_approved: true,
            frontmatter_publish: false,
            allowlisted: true,
            updated_at: "2026-12-09T08:00:00Z",
          },
        ],
      }),
    );

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/garden-snapshots",
      () => ({ items: [] }),
    );

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/companion/gardens/publish",
      () => {
        if (blockHosted) {
          return new Response(
            JSON.stringify({
              code: "GARDEN_SECRET_SCAN_BLOCKED",
              message: "Public Garden publish blocked due to secret findings.",
              findings: [
                {
                  file: "topics/hybrid-search.md",
                  line: 9,
                  column: 4,
                  rule: "openai_api_key",
                  severity: "critical",
                  masked_location:
                    "topics/hybrid-search.md:9:4 [redacted 42 chars]",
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
          slug: "hybrid-garden",
          title: "Hybrid Garden",
          local_only: false,
          public_url: "https://garden.companion.example/hybrid-garden",
          page_count: 1,
          bundle_sha256: "a".repeat(64),
          csp_policy: "default-src 'none'; style-src 'unsafe-inline'",
          published_at: "2026-12-13T12:00:00Z",
          files: [],
        };
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <WikiGardenExportDialog
            initialSection="snapshots"
            onClose={vi.fn()}
            tenantId="tenant_1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await screen.findByText("Pages included in next snapshot (1)");
    const hostedButton = screen.getByRole("button", {
      name: "Publish hosted to Companion",
    });

    // 1. HTTP 422 GARDEN_SECRET_SCAN_BLOCKED reuses GardenBlockedAlertCard.
    fireEvent.click(hostedButton);
    await screen.findByText("Export blocked: potential secrets detected");
    expect(
      screen.getByText("topics/hybrid-search.md:9:4 [redacted 42 chars]"),
    ).toBeTruthy();

    // 2. Clean hosted publish shows live URL and Settings › Companion link.
    blockHosted = false;
    fireEvent.click(hostedButton);
    await screen.findByText("Hosted Public Garden published");
    expect(
      screen.getByText("https://garden.companion.example/hybrid-garden"),
    ).toBeTruthy();
    expect(
      screen
        .getByRole("link", { name: "Manage in Settings › Companion" })
        .getAttribute("href"),
    ).toBe("/t/tenant_1/settings/companion");
  });

  it("localizes collection names in zh-CN and locks same-tick snapshot publish and revoke (#1446)", async () => {
    await setLanguage("zh-CN");
    try {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/personal-wiki/garden-publish-approvals",
        () => ({
          items: [
            {
              page_key: "projects/sync-arch.md",
              document_id: "doc_proj_1",
              slug: "sync-arch",
              title: "LingerX Sync Architecture",
              collection: "projects",
              eligible: true,
              publish_approved: true,
              frontmatter_publish: false,
              allowlisted: true,
              updated_at: "2026-12-09T08:00:00Z",
            },
          ],
        }),
      );
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/personal-wiki/garden-snapshots",
        () => ({
          items: [
            {
              id: "gsnap-130",
              title: "Snapshot 130",
              description: "",
              page_count: 1,
              guide_enabled: false,
              revoked: false,
              share_path: "/public/garden/gsnap-130",
              created_at: "2026-12-10T08:00:00Z",
            },
          ],
        }),
      );
      let resolvePublish!: (value: unknown) => void;
      const publishSpy = vi.fn(
        () =>
          new Promise((resolve) => {
            resolvePublish = resolve;
          }),
      );
      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/personal-wiki/garden-snapshots",
        publishSpy,
      );
      let resolveRevoke!: (value: unknown) => void;
      const revokeSpy = vi.fn(
        () =>
          new Promise((resolve) => {
            resolveRevoke = resolve;
          }),
      );
      runtime.server.on(
        "DELETE",
        "/v0/tenants/{tenantId}/personal-wiki/garden-snapshots/{snapshotId}",
        revokeSpy,
      );

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <WikiGardenExportDialog
              initialSection="snapshots"
              onClose={vi.fn()}
              tenantId="tenant_1"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      expect(
        await screen.findByText("LingerX Sync Architecture"),
      ).toBeVisible();
      expect(screen.getByText(`(${zhCN.wiki.projects})`)).toBeVisible();
      expect(screen.queryByText("(projects)")).toBeNull();

      const publishBtn = screen.getByRole("button", {
        name: zhCN.wikiLiving.gardenSnapshotPublishAction,
      });
      fireEvent.click(publishBtn);
      fireEvent.click(publishBtn);
      await waitFor(() => expect(publishSpy).toHaveBeenCalledTimes(1));
      resolvePublish({
        id: "gsnap-131",
        title: "Snapshot 131",
        description: "",
        page_count: 1,
        guide_enabled: false,
        revoked: false,
        share_path: "/public/garden/gsnap-131",
        created_at: "2026-12-15T08:00:00Z",
      });

      const revokePrefix =
        uxA11yW2Zh.uxA11yW2.revokeGardenSnapshotTarget.split("{title}")[0]!;
      const confirmPrefix =
        uxA11yW2Zh.uxA11yW2.confirmRevokeGardenSnapshotTarget.split(
          "{title}",
        )[0]!;
      const revokeTrigger = screen.getByRole("button", {
        name: (label) => label.startsWith(revokePrefix),
      });
      fireEvent.click(revokeTrigger);
      const confirmRevoke = screen.getByRole("button", {
        name: (label) => label.startsWith(confirmPrefix),
      });
      fireEvent.click(confirmRevoke);
      fireEvent.click(confirmRevoke);
      await waitFor(() => expect(revokeSpy).toHaveBeenCalledTimes(1));
      resolveRevoke(new Response(null, { status: 204 }));
    } finally {
      resetLanguageForTest();
    }
  });

  it("blocks unsafe share_path payloads including cross-origin https, WHATWG authority forms, and non-string objects", async () => {
    const unsafePayloads: readonly unknown[] = [
      "data:text/html,<script>alert(1)</script>",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "//evil.example/phish",
      "/\\evil.example",
      "http://evil.example/snap",
      "https://evil.example/phish",
      "https:///@evil.example/phish",
      "https:evil.example/phish",
      "https:/evil.example/phish",
      "https:///evil.example/phish",
      "https://user:pass@example.com/snap",
      "/garden/s/control\nchar",
      { nested: 1 },
    ];

    for (const payload of unsafePayloads) {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/personal-wiki/garden-publish-approvals",
        () => ({
          items: [
            {
              page_key: "topics/architecture.md",
              document_id: "doc_arch_1",
              slug: "architecture",
              title: "Architecture Notes",
              collection: "topics",
              eligible: true,
              publish_approved: true,
              frontmatter_publish: false,
              allowlisted: true,
              updated_at: "2026-12-30T08:00:00Z",
            },
          ],
        }),
      );
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/personal-wiki/garden-snapshots",
        () => ({ items: [] }),
      );
      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/personal-wiki/garden-snapshots",
        () => ({
          id: "gsnap-unsafe",
          title: "Unsafe Snapshot",
          description: "",
          page_count: 1,
          guide_enabled: false,
          revoked: false,
          share_path: payload,
          created_at: "2026-12-30T08:00:00Z",
        }),
      );

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const rendered = render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <WikiGardenExportDialog
              initialSection="snapshots"
              onClose={vi.fn()}
              tenantId="tenant_1"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      await screen.findByText("Pages included in next snapshot (1)");
      fireEvent.click(
        screen.getByRole("button", { name: "Publish immutable snapshot" }),
      );
      await screen.findByText("Snapshot published");

      expect(screen.queryByRole("link", { name: "Open snapshot" })).toBeNull();
      expect(
        screen.queryByRole("button", { name: "Copy share link" }),
      ).toBeNull();
      expect(
        screen.getByTestId("garden-snapshot-unsafe-share-notice"),
      ).toHaveTextContent(
        "Share link hidden: the server returned an unsupported or unsafe link format.",
      );
      const dialog = screen.getByRole("dialog");
      expect(dialog.querySelector("a[href]")).toBeNull();
      expect(dialog.querySelector("code")).toBeNull();
      if (typeof payload === "string") {
        expect(dialog.textContent).not.toContain(payload);
      }

      rendered.unmount();
    }
  });

  it("renders valid same-origin relative share_path URLs with safe anchor attributes", async () => {
    const cases = [
      {
        sharePath: "/garden/s/snap-demo-01",
        expectedHref: "/garden/s/snap-demo-01",
        expectedCodeSuffix: "/garden/s/snap-demo-01",
      },
      {
        sharePath: "/s/garden/snap-demo-02?view=full#top",
        expectedHref: "/s/garden/snap-demo-02?view=full#top",
        expectedCodeSuffix: "/s/garden/snap-demo-02?view=full#top",
      },
    ];

    for (const testCase of cases) {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/personal-wiki/garden-publish-approvals",
        () => ({
          items: [
            {
              page_key: "topics/architecture.md",
              document_id: "doc_arch_1",
              slug: "architecture",
              title: "Architecture Notes",
              collection: "topics",
              eligible: true,
              publish_approved: true,
              frontmatter_publish: false,
              allowlisted: true,
              updated_at: "2026-12-30T08:00:00Z",
            },
          ],
        }),
      );
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/personal-wiki/garden-snapshots",
        () => ({ items: [] }),
      );
      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/personal-wiki/garden-snapshots",
        () => ({
          id: "gsnap-valid",
          title: "Valid Snapshot",
          description: "",
          page_count: 1,
          guide_enabled: false,
          revoked: false,
          share_path: testCase.sharePath,
          created_at: "2026-12-30T08:00:00Z",
        }),
      );

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const rendered = render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <WikiGardenExportDialog
              initialSection="snapshots"
              onClose={vi.fn()}
              tenantId="tenant_1"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      await screen.findByText("Pages included in next snapshot (1)");
      fireEvent.click(
        screen.getByRole("button", { name: "Publish immutable snapshot" }),
      );
      await screen.findByText("Snapshot published");

      const link = screen.getByRole("link", { name: "Open snapshot" });
      expect(link.getAttribute("href")).toBe(testCase.expectedHref);
      expect(link.getAttribute("rel")).toBe("noopener noreferrer");
      expect(link.getAttribute("target")).toBe("_blank");
      expect(
        screen.getByRole("button", { name: "Copy share link" }),
      ).toBeVisible();
      const dialog = screen.getByRole("dialog");
      expect(dialog.querySelector("code")?.textContent).toContain(
        testCase.expectedCodeSuffix,
      );
      expect(
        screen.queryByTestId("garden-snapshot-unsafe-share-notice"),
      ).toBeNull();

      rendered.unmount();
    }
  });

  it("sanitizes hosted Companion public_url in banner and survives object-typed public_url (#3496)", async () => {
    const unsafeUrls: readonly unknown[] = [
      "data:text/html,<script>alert(1)</script>",
      "javascript:alert(1)",
      "https:///@evil.example/phish",
      "https:evil.example/phish",
      "http://evil.example/phish",
      "//evil.example/phish",
      "/\\evil.example/phish",
      { nested: 1 },
    ];

    for (const unsafeUrl of unsafeUrls) {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/personal-wiki/garden-publish-approvals",
        () => ({
          items: [
            {
              page_key: "topics/architecture.md",
              document_id: "doc_arch_1",
              slug: "architecture",
              title: "Architecture Notes",
              collection: "topics",
              eligible: true,
              publish_approved: true,
              frontmatter_publish: false,
              allowlisted: true,
              updated_at: "2026-12-30T08:00:00Z",
            },
          ],
        }),
      );
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/personal-wiki/garden-snapshots",
        () => ({ items: [] }),
      );
      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/companion/gardens/publish",
        () => ({
          slug: "qa-garden",
          title: "QA Garden",
          local_only: false,
          public_url: unsafeUrl,
          page_count: 1,
          bundle_sha256: "a".repeat(64),
          csp_policy: "default-src 'none'",
          published_at: "2026-12-30T12:00:00Z",
          files: [],
        }),
      );

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const rendered = render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <WikiGardenExportDialog
              initialSection="snapshots"
              onClose={vi.fn()}
              tenantId="tenant_1"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      await screen.findByText("Pages included in next snapshot (1)");
      fireEvent.click(
        screen.getByRole("button", { name: "Publish hosted to Companion" }),
      );
      const banner = await screen.findByTestId(
        "garden-companion-published-banner",
      );

      expect(
        screen.queryByRole("link", { name: "Open hosted Garden" }),
      ).toBeNull();
      expect(
        screen.queryByRole("button", { name: "Copy hosted URL" }),
      ).toBeNull();
      expect(banner.querySelector("code")).toBeNull();
      expect(
        screen.getByTestId("garden-companion-unsafe-url-notice"),
      ).toHaveTextContent(
        "Hosted Garden link hidden: the server returned an unsupported or unsafe URL format.",
      );

      rendered.unmount();
    }
  });

  it("renders alert card cleanly on malformed HTTP 422 findings and malformed HTTP 200 redactions (#3496)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-wiki/garden-export",
      () => ({
        blocked: false,
        pages: [
          {
            document_id: "document_wiki_1",
            page_key: "topics/hybrid-search.md",
            slug: "hybrid-search",
            title: "Hybrid Search ADR",
            collection: "topics",
            updated_at: "2026-12-30T12:00:00Z",
            original_markdown: "# ADR\n",
            sanitized_markdown: "# ADR\n",
            redactions: [
              null,
              "bad",
              { kind: null, description: { nested: 1 }, count: "bad" },
              { kind: 123, description: null, count: 2 },
              {
                kind: "personal_emails",
                description: "Emails",
                count: 1,
              },
            ],
          },
        ],
      }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/garden-publish-approvals",
      () => ({
        items: [
          {
            page_key: "topics/hybrid-search.md",
            document_id: "doc_topic_1",
            slug: "hybrid-search",
            title: "Hybrid Search ADR",
            collection: "topics",
            eligible: true,
            publish_approved: true,
            frontmatter_publish: false,
            allowlisted: true,
            updated_at: "2026-12-30T08:00:00Z",
          },
        ],
      }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/garden-snapshots",
      () => ({ items: [] }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-wiki/garden-snapshots",
      () =>
        new Response(
          JSON.stringify({
            blocked: true,
            code: "SECRET_SCAN_BLOCKED",
            message: "Blocked",
            findings: [
              null,
              { rule: 999, severity: 888, masked_location: 777 },
              {
                file: { nested: 1 },
                rule: { nested: 2 },
                severity: null,
                masked_location: { nested: 3 },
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
    await screen.findByText("Secret scan passed");
    expect(screen.getByText("123 (2)")).toBeVisible();
    expect(
      screen.getByText("Redacted personal email addresses (1)"),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("tab", { name: "Public snapshots" }));
    await screen.findByText("Pages included in next snapshot (1)");
    fireEvent.click(
      screen.getByRole("button", { name: "Publish immutable snapshot" }),
    );
    await screen.findByText("Export blocked: potential secrets detected");
    expect(screen.getByText("777")).toBeVisible();
    expect(screen.getByText(/888 \u00b7 999/)).toBeVisible();
    expect(screen.getByText("redacted")).toBeVisible();
  });

  it("renders allowlist and snapshots cleanly when approvals omit collection or include malformed entries", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/garden-publish-approvals",
      () => ({
        items: [
          null,
          "bad-entry",
          { title: "Missing page key" },
          {
            page_key: "topics/missing-collection.md",
            document_id: "doc_missing_col",
            slug: "missing-collection",
            title: "Missing Collection Page",
            eligible: true,
            publish_approved: true,
            frontmatter_publish: false,
            allowlisted: true,
            updated_at: "2026-12-30T08:00:00Z",
          },
          {
            page_key: "contacts/null-collection.md",
            document_id: "doc_null_col",
            slug: "null-collection",
            title: "Null Collection Private Page",
            collection: null,
            eligible: false,
            publish_approved: false,
            frontmatter_publish: false,
            allowlisted: false,
            updated_at: "2026-12-30T08:00:00Z",
          },
        ],
      }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/garden-snapshots",
      () => ({ items: [null, { id: "" }] }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <WikiGardenExportDialog
            initialSection="allowlist"
            onClose={vi.fn()}
            tenantId="tenant_1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Missing Collection Page")).toBeVisible();
    expect(screen.getByText("Null Collection Private Page")).toBeVisible();
    expect(screen.getAllByText("Other pages")).toHaveLength(2);

    fireEvent.click(screen.getByRole("tab", { name: "Public snapshots" }));
    expect(
      await screen.findByText("Pages included in next snapshot (1)"),
    ).toBeVisible();
    expect(screen.getByText("(Other pages)")).toBeVisible();
  });
});
