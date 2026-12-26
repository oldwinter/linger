import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubDocument,
  TeamHubDocumentVersion,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import wikiRollbackZhCN from "@/i18n/locales/lingerx/wiki-rollback-lingerx.zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { WikiLivingActions } from "./wiki-living-actions";
import { WikiMarkdownDiffView } from "./wiki-markdown-diff-view";
import {
  buildCollapsedDiffBlocks,
  classifyWikiRollbackConflict,
  countDiffChanges,
  createRollbackIdempotencyKey,
  parseRollbackProvenance,
} from "./wiki-rollback-model";
import {
  WikiRollbackUndoBar,
  type WikiRollbackNotice,
} from "./wiki-rollback-undo-bar";
import { WikiVersionTimelineDialog } from "./wiki-version-timeline-dialog";

const TENANT_ID = "tenant-northstar";
const DOC_ID = "doc-wiki-overview";

function makeVersion(
  overrides: Partial<TeamHubDocumentVersion> & {
    id: string;
    version_number: number;
  },
): TeamHubDocumentVersion {
  return {
    id: overrides.id,
    document_id: DOC_ID,
    version_number: overrides.version_number,
    filename: "overview.md",
    representation_format: "markdown",
    media_type: "text/markdown",
    size_bytes: 120,
    sha256:
      overrides.sha256 ??
      `${overrides.version_number}`.padStart(64, "a").slice(0, 64),
    source: "wiki_page",
    created_at:
      overrides.created_at ??
      `2026-12-2${Math.min(overrides.version_number, 6)}T10:00:00Z`,
    created_by: overrides.created_by ?? {
      id: "actor-human-1",
      tenant_id: TENANT_ID,
      kind: "human",
      display_name: "Alice",
    },
    base_version_id: overrides.base_version_id,
    source_invocation_id: overrides.source_invocation_id,
  };
}

function makeWikiDocument(
  currentVersion: TeamHubDocumentVersion,
  overrides: Partial<TeamHubDocument> = {},
): TeamHubDocument {
  return {
    id: DOC_ID,
    tenant_id: TENANT_ID,
    title: "Project Overview.md",
    format: "markdown",
    representation_format: "markdown",
    status: "active",
    draft_capability: "read",
    can_edit_native_content: false,
    owner: {
      id: "actor-agent-anotherme",
      tenant_id: TENANT_ID,
      kind: "agent",
      display_name: "Another Me",
    },
    creator: {
      id: "actor-agent-anotherme",
      tenant_id: TENANT_ID,
      kind: "agent",
      display_name: "Another Me",
    },
    current_version: {
      id: currentVersion.id,
      version_number: currentVersion.version_number,
      sha256: currentVersion.sha256,
    },
    from: [
      {
        binding_kind: "wiki_page",
        context_id: "wiki-personal-1",
        label: "Personal Wiki",
        page_key: "projects/overview.md",
      },
    ],
    capabilities: {
      read: true,
      write: false,
      manage: false,
      delete: false,
      duplicate: false,
      export: false,
      comment: false,
      use_as_context: false,
    },
    created_at: "2026-12-20T09:00:00Z",
    updated_at: currentVersion.created_at,
    ...overrides,
  };
}

function renderWithProviders(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  ui: ReactNode,
) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>{ui}</TeamHubRuntimeProvider>
      </QueryClientProvider>,
    ),
  };
}

describe("wiki rollback model helpers", () => {
  it("parses rollback provenance tags strictly", () => {
    expect(parseRollbackProvenance("wiki_rollback_v3")).toEqual({
      restoredFromVersionNumber: 3,
    });
    expect(parseRollbackProvenance("wiki_rollback_v12")).toEqual({
      restoredFromVersionNumber: 12,
    });
    expect(parseRollbackProvenance("wiki_rollback_v0")).toBeNull();
    expect(parseRollbackProvenance("wiki_rollback_v2_extra")).toBeNull();
    expect(parseRollbackProvenance(undefined)).toBeNull();
    expect(parseRollbackProvenance(null)).toBeNull();
  });

  it("generates valid Idempotency-Key values", () => {
    const first = createRollbackIdempotencyKey();
    const second = createRollbackIdempotencyKey();
    expect(first).toMatch(/^[A-Za-z0-9._:-]{8,128}$/);
    expect(second).toMatch(/^[A-Za-z0-9._:-]{8,128}$/);
    expect(first).not.toBe(second);
  });

  it("classifies 409 conflicts from structured error codes and details", () => {
    const versionConflict = new TeamHubError({
      code: "DOCUMENT_VERSION_CONFLICT",
      message: "conflict",
      status: 409,
      details: [
        { field: "expected_current_version_id", reason: "ver-5" },
        { field: "current_version_number", reason: "5" },
      ],
    });
    expect(classifyWikiRollbackConflict(versionConflict)).toEqual({
      kind: "version_conflict",
      currentVersionId: "ver-5",
      currentVersionNumber: 5,
    });

    const refreshConflict = new TeamHubError({
      code: "WIKI_REFRESH_IN_PROGRESS",
      message: "refreshing",
      status: 409,
    });
    expect(classifyWikiRollbackConflict(refreshConflict)).toEqual({
      kind: "refresh_in_progress",
    });

    expect(
      classifyWikiRollbackConflict(
        new TeamHubError({
          code: "NOT_FOUND",
          message: "missing",
          status: 404,
        }),
      ),
    ).toBeNull();
  });

  it("collapses long unchanged diff context runs cleanly", () => {
    const lines = [
      ...Array.from({ length: 8 }, (_, index) => ({
        id: `eq-top-${index}`,
        kind: "equal" as const,
        text: `Line ${index}`,
      })),
      { id: "rm-1", kind: "remove" as const, text: "Old heading" },
      { id: "add-1", kind: "add" as const, text: "New heading" },
      ...Array.from({ length: 8 }, (_, index) => ({
        id: `eq-bot-${index}`,
        kind: "equal" as const,
        text: `Tail ${index}`,
      })),
    ];
    expect(countDiffChanges(lines)).toEqual({ added: 1, removed: 1 });
    const blocks = buildCollapsedDiffBlocks(lines, 2);
    expect(blocks.some((block) => block.kind === "collapsed")).toBe(true);
  });
});

describe("WikiLivingActions", () => {
  afterEach(() => {
    resetLanguageForTest();
  });

  it("shows Version history when capabilities.read is true even when capabilities.export is false", () => {
    const onOpenTimeline = vi.fn();
    const onExport = vi.fn();
    render(
      <WikiLivingActions
        canExport={false}
        canRead
        onExport={onExport}
        onOpenTimeline={onOpenTimeline}
      />,
    );

    const historyButton = screen.getByRole("button", {
      name: "Version history",
    });
    expect(historyButton).toBeVisible();
    expect(screen.queryByRole("button", { name: "Export" })).toBeNull();

    fireEvent.click(historyButton);
    expect(onOpenTimeline).toHaveBeenCalledTimes(1);
  });

  it("independently shows Export only when capabilities.export is true", () => {
    const onExport = vi.fn();
    render(
      <WikiLivingActions
        canExport
        canRead
        onExport={onExport}
        onOpenTimeline={vi.fn()}
      />,
    );

    expect(
      screen.getByRole("button", { name: "Version history" }),
    ).toBeVisible();
    const exportButton = screen.getByRole("button", { name: "Export" });
    expect(exportButton).toBeVisible();
    fireEvent.click(exportButton);
    expect(onExport).toHaveBeenCalledTimes(1);
  });
});

describe("WikiMarkdownDiffView", () => {
  it("collapses unchanged lines by default and expands them on click", () => {
    const top = Array.from({ length: 7 }, (_, i) => `Intro line ${i + 1}`);
    const bottom = Array.from({ length: 7 }, (_, i) => `Footer line ${i + 1}`);
    render(
      <WikiMarkdownDiffView
        after={[...top, "Restored paragraph", ...bottom].join("\n")}
        afterLabel="After restore (v1)"
        before={[...top, "Latest paragraph", ...bottom].join("\n")}
        beforeLabel="Current (v3)"
        collapseContext
      />,
    );

    expect(screen.getByText("+1 / -1 lines")).toBeVisible();
    expect(screen.getByText("Latest paragraph")).toBeVisible();
    expect(screen.getByText("Restored paragraph")).toBeVisible();
    expect(screen.queryByText("Intro line 1")).toBeNull();

    const expandButtons = screen.getAllByRole("button", {
      name: /Show \d+ unchanged lines/,
    });
    fireEvent.click(expandButtons[0]!);
    expect(screen.getByText("Intro line 1")).toBeVisible();
  });
});

describe("WikiVersionTimelineDialog & WikiRollbackUndoBar", () => {
  afterEach(() => {
    resetLanguageForTest();
  });

  it("renders provenance badge, supports Everyday/Engineering toggle, restores losslessly, and supports one-click Undo", async () => {
    const runtime = createTestTeamHubRuntime();
    const v1 = makeVersion({ id: "ver-1", version_number: 1 });
    const v2 = makeVersion({
      id: "ver-2",
      version_number: 2,
      base_version_id: "ver-1",
      source_invocation_id: "wiki_rollback_v1",
    });
    const v3 = makeVersion({ id: "ver-3", version_number: 3 });
    let versions = [v3, v2, v1];
    let doc = makeWikiDocument(v3);

    const contentByVersion: Record<string, string> = {
      "ver-1": "# Overview\n\nOriginal crisp summary.\n",
      "ver-2": "# Overview\n\nOriginal crisp summary.\n",
      "ver-3": "# Overview\n\nNoisy draft summary.\n",
    };

    const rollbackCalls: Array<{
      idempotencyKey: string | null;
      targetVersionId: string;
      expectedCurrentVersionId: string;
    }> = [];

    runtime.server.on("GET", "/v0/documents/{documentId}", () => doc);
    runtime.server.on("GET", "/v0/documents/{documentId}/versions", () => ({
      items: versions,
      page: { has_more: false },
    }));
    runtime.server.on(
      "GET",
      "/v0/document-versions/{documentVersionId}/content",
      ({ params }) =>
        new Response(contentByVersion[params.documentVersionId!] ?? "", {
          headers: { "content-type": "text/markdown; charset=utf-8" },
        }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-wiki/documents/{documentId}/versions/{documentVersionId}/rollback",
      ({ body, params, request }) => {
        const parsed = body as { expected_current_version_id: string };
        rollbackCalls.push({
          idempotencyKey: request.headers.get("Idempotency-Key"),
          targetVersionId: params.documentVersionId!,
          expectedCurrentVersionId: parsed.expected_current_version_id,
        });
        const target = versions.find(
          (item) => item.id === params.documentVersionId,
        )!;
        const nextNumber = (versions[0]?.version_number ?? 0) + 1;
        const created = makeVersion({
          id: `ver-${nextNumber}`,
          version_number: nextNumber,
          base_version_id: target.id,
          source_invocation_id: `wiki_rollback_v${target.version_number}`,
        });
        contentByVersion[created.id] = contentByVersion[target.id] ?? "";
        versions = [created, ...versions];
        doc = makeWikiDocument(created);
        return new Response(
          JSON.stringify({
            status: "restored",
            version: created,
            restored_from_version_id: target.id,
            restored_from_version_number: target.version_number,
            wiki_revision_id: `rev-${nextNumber}`,
          }),
          {
            status: 201,
            headers: { "content-type": "application/json" },
          },
        );
      },
    );

    function Harness() {
      const [open, setOpen] = useState(true);
      const [notice, setNotice] = useState<WikiRollbackNotice | null>(null);
      return (
        <>
          {open ? (
            <WikiVersionTimelineDialog
              client={runtime.client}
              document={doc}
              onClose={() => setOpen(false)}
              onRollbackSettled={(outcome) =>
                setNotice(
                  outcome.status === "already_current"
                    ? { kind: "already_current" }
                    : { kind: "restored", outcome },
                )
              }
              tenantId={TENANT_ID}
            />
          ) : null}
          <WikiRollbackUndoBar
            client={runtime.client}
            documentId={DOC_ID}
            notice={notice}
            onNoticeChange={setNotice}
            tenantId={TENANT_ID}
          />
        </>
      );
    }

    renderWithProviders(runtime, <Harness />);

    expect(await screen.findByText("Restored from v1")).toBeVisible();
    expect(screen.queryByText("Version ID")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Engineering" }));
    expect(screen.getByText("Version ID")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Everyday" }));
    expect(screen.queryByText("Version ID")).toBeNull();

    const restoreButtons = screen.getAllByRole("button", {
      name: "Restore this version",
    });
    // Click restore on v1 (the second historical button after v2).
    fireEvent.click(restoreButtons[restoreButtons.length - 1]!);

    const confirmHeading = await screen.findByRole("heading", {
      name: "Restore version v1?",
    });
    const confirmDialog = confirmHeading.closest("dialog")!;
    expect(
      await within(confirmDialog).findByText("Original crisp summary."),
    ).toBeVisible();
    expect(
      within(confirmDialog).getByText("Noisy draft summary."),
    ).toBeVisible();

    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "Restore version" }),
    );

    expect(await screen.findByText("Restored v1 as v4")).toBeVisible();
    expect(rollbackCalls).toHaveLength(1);
    expect(rollbackCalls[0]?.targetVersionId).toBe("ver-1");
    expect(rollbackCalls[0]?.expectedCurrentVersionId).toBe("ver-3");
    expect(rollbackCalls[0]?.idempotencyKey).toMatch(
      /^[A-Za-z0-9._:-]{8,128}$/,
    );

    // Trigger post-restore one-click Undo back to ver-3.
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(await screen.findByText("Reverted back to v5.")).toBeVisible();
    expect(rollbackCalls).toHaveLength(2);
    expect(rollbackCalls[1]?.targetVersionId).toBe("ver-3");
    expect(rollbackCalls[1]?.expectedCurrentVersionId).toBe("ver-4");
  });

  it("handles 409 DOCUMENT_VERSION_CONFLICT inline with Refresh & Re-compare and fresh Idempotency-Key", async () => {
    const runtime = createTestTeamHubRuntime();
    const v1 = makeVersion({ id: "ver-1", version_number: 1 });
    const v2 = makeVersion({ id: "ver-2", version_number: 2 });
    const v3 = makeVersion({ id: "ver-3", version_number: 3 });
    let versions = [v2, v1];
    let doc = makeWikiDocument(v2);

    const contentByVersion: Record<string, string> = {
      "ver-1": "# Overview\n\nBaseline content.\n",
      "ver-2": "# Overview\n\nStale content.\n",
      "ver-3": "# Overview\n\nConcurrent update content.\n",
    };

    const keysUsed: string[] = [];
    let attempt = 0;

    runtime.server.on("GET", "/v0/documents/{documentId}", () => doc);
    runtime.server.on("GET", "/v0/documents/{documentId}/versions", () => ({
      items: versions,
      page: { has_more: false },
    }));
    runtime.server.on(
      "GET",
      "/v0/document-versions/{documentVersionId}/content",
      ({ params }) =>
        new Response(contentByVersion[params.documentVersionId!] ?? "", {
          headers: { "content-type": "text/markdown; charset=utf-8" },
        }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-wiki/documents/{documentId}/versions/{documentVersionId}/rollback",
      ({ body, request }) => {
        attempt += 1;
        keysUsed.push(request.headers.get("Idempotency-Key") ?? "");
        const parsed = body as { expected_current_version_id: string };
        if (attempt === 1) {
          versions = [v3, v2, v1];
          doc = makeWikiDocument(v3);
          return new Response(
            JSON.stringify({
              error: {
                code: "DOCUMENT_VERSION_CONFLICT",
                message: "Document current Version changed",
                request_id: "req-conflict-1",
                details: [
                  { field: "expected_current_version_id", reason: "ver-3" },
                  { field: "current_version_number", reason: "3" },
                ],
              },
            }),
            {
              status: 409,
              headers: { "content-type": "application/json" },
            },
          );
        }
        expect(parsed.expected_current_version_id).toBe("ver-3");
        return new Response(
          JSON.stringify({
            status: "already_current",
            version: v3,
            restored_from_version_id: "ver-1",
            restored_from_version_number: 1,
            wiki_revision_id: "rev-3",
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      },
    );

    const onClose = vi.fn();
    const onSettled = vi.fn();

    renderWithProviders(
      runtime,
      <WikiVersionTimelineDialog
        client={runtime.client}
        document={doc}
        onClose={onClose}
        onRollbackSettled={onSettled}
        tenantId={TENANT_ID}
      />,
    );

    const restoreButton = await screen.findByRole("button", {
      name: "Restore this version",
    });
    fireEvent.click(restoreButton);

    const confirmHeading = await screen.findByRole("heading", {
      name: "Restore version v1?",
    });
    const confirmDialog = confirmHeading.closest("dialog")!;

    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "Restore version" }),
    );

    const alert = await within(confirmDialog).findByRole("alert");
    expect(alert).toHaveTextContent(
      "This page changed while you were reviewing",
    );
    expect(alert).toHaveTextContent("Version v3 is now active.");
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(
      within(confirmDialog).getByRole("button", {
        name: "Refresh & Re-compare",
      }),
    );

    await waitFor(() => {
      expect(within(confirmDialog).queryByRole("alert")).toBeNull();
    });
    expect(
      await within(confirmDialog).findByText("Concurrent update content."),
    ).toBeVisible();

    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "Restore version" }),
    );

    await waitFor(() => {
      expect(onSettled).toHaveBeenCalledWith(
        expect.objectContaining({ status: "already_current" }),
      );
    });
    expect(keysUsed).toHaveLength(2);
    expect(keysUsed[0]).not.toBe(keysUsed[1]);
  });

  it("handles 409 WIKI_REFRESH_IN_PROGRESS inline without closing the modal", async () => {
    const runtime = createTestTeamHubRuntime();
    const v1 = makeVersion({ id: "ver-1", version_number: 1 });
    const v2 = makeVersion({ id: "ver-2", version_number: 2 });
    const doc = makeWikiDocument(v2);

    runtime.server.on("GET", "/v0/documents/{documentId}/versions", () => ({
      items: [v2, v1],
      page: { has_more: false },
    }));
    runtime.server.on(
      "GET",
      "/v0/document-versions/{documentVersionId}/content",
      () =>
        new Response("# Content\n", {
          headers: { "content-type": "text/markdown; charset=utf-8" },
        }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-wiki/documents/{documentId}/versions/{documentVersionId}/rollback",
      () =>
        new Response(
          JSON.stringify({
            error: {
              code: "WIKI_REFRESH_IN_PROGRESS",
              message: "Personal Wiki refresh is in progress",
              request_id: "req-refresh-1",
            },
          }),
          {
            status: 409,
            headers: { "content-type": "application/json" },
          },
        ),
    );

    const onClose = vi.fn();
    renderWithProviders(
      runtime,
      <WikiVersionTimelineDialog
        client={runtime.client}
        document={doc}
        onClose={onClose}
        onRollbackSettled={vi.fn()}
        tenantId={TENANT_ID}
      />,
    );

    fireEvent.click(
      await screen.findByRole("button", { name: "Restore this version" }),
    );
    const confirmHeading = await screen.findByRole("heading", {
      name: "Restore version v1?",
    });
    const confirmDialog = confirmHeading.closest("dialog")!;
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "Restore version" }),
    );

    const alert = await within(confirmDialog).findByRole("alert");
    expect(alert).toHaveTextContent("Personal Wiki is refreshing right now");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("renders complete localized Simplified Chinese copy from the lingerx shard", async () => {
    await act(() => setLanguage("zh-CN"));
    const runtime = createTestTeamHubRuntime();
    const v1 = makeVersion({ id: "ver-1", version_number: 1 });
    const v2 = makeVersion({
      id: "ver-2",
      version_number: 2,
      source_invocation_id: "wiki_rollback_v1",
    });
    const doc = makeWikiDocument(v2);

    runtime.server.on("GET", "/v0/documents/{documentId}/versions", () => ({
      items: [v2, v1],
      page: { has_more: false },
    }));
    runtime.server.on(
      "GET",
      "/v0/document-versions/{documentVersionId}/content",
      () =>
        new Response("# Wiki\n", {
          headers: { "content-type": "text/markdown; charset=utf-8" },
        }),
    );

    renderWithProviders(
      runtime,
      <WikiVersionTimelineDialog
        client={runtime.client}
        document={doc}
        onClose={vi.fn()}
        onRollbackSettled={vi.fn()}
        tenantId={TENANT_ID}
      />,
    );

    const zh = wikiRollbackZhCN.wikiRollback;
    expect(
      screen.getByRole("heading", { name: zh.timelineTitle }),
    ).toBeVisible();
    const badges = await screen.findAllByText(
      zh.restoredFromBadge.replace("{version}", "1"),
    );
    expect(badges.length).toBeGreaterThan(0);
    expect(badges[0]).toBeVisible();
    expect(
      screen.getByRole("button", { name: zh.restoreThisVersion }),
    ).toBeVisible();
  });
});
