import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StrictMode, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubDocumentVersion } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import wikiRollbackZhCN from "@/i18n/locales/lingerx/wiki-rollback-lingerx.zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { WikiLivingActions } from "../wiki-living-actions";
import { WikiEvolutionTimeline } from "../wiki-evolution-timeline";
import { WikiRollbackConfirmDialog } from "./wiki-rollback-confirm-dialog";
import {
  classifyWikiRollbackConflict,
  createRollbackIdempotencyKey,
  parseRollbackProvenance,
  shortContentDigest,
} from "./wiki-rollback-model";
import {
  WikiRollbackUndoBar,
  type WikiRollbackNotice,
} from "./wiki-rollback-undo-bar";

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

  it("generates valid Idempotency-Key values and handles nullable digests safely", () => {
    const first = createRollbackIdempotencyKey();
    const second = createRollbackIdempotencyKey();
    expect(first).toMatch(/^[A-Za-z0-9._:-]{8,128}$/);
    expect(second).toMatch(/^[A-Za-z0-9._:-]{8,128}$/);
    expect(first).not.toBe(second);
    expect(shortContentDigest("abcdef0123456789")).toBe("abcdef012345");
    expect(shortContentDigest(null)).toBe("");
    expect(shortContentDigest(undefined)).toBe("");
    expect(parseRollbackProvenance(123 as unknown as string)).toBeNull();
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
});

describe("WikiEvolutionTimeline rollback flow & WikiRollbackUndoBar", () => {
  afterEach(() => {
    resetLanguageForTest();
  });

  it("renders provenance badge, opens diff confirm modal with Everyday/Engineering copy, restores losslessly, and supports one-click Undo", async () => {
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

    renderWithProviders(
      runtime,
      <WikiLivingActions
        canRestore
        documentId={DOC_ID}
        tenantId={TENANT_ID}
        title="Overview"
        updatedAt={v3.created_at}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Version history" }));

    expect(await screen.findByText("Restored from v1")).toBeVisible();
    const restoreButtons = await screen.findAllByRole("button", {
      name: "Restore this version",
    });
    expect(restoreButtons).toHaveLength(2);
    fireEvent.click(restoreButtons[restoreButtons.length - 1]!);

    const confirmHeading = await screen.findByRole("heading", {
      name: "Restore version v1?",
    });
    const confirmDialog = confirmHeading.closest("dialog")!;

    expect(within(confirmDialog).queryByText("Version ID")).toBeNull();
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "Engineering" }),
    );
    expect(within(confirmDialog).getByText("Version ID")).toBeVisible();
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "Everyday" }),
    );

    expect(await within(confirmDialog).findByText(/Original/)).toBeVisible();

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

    const contentByVersion: Record<string, string> = {
      "ver-1": "# Overview\n\nBaseline content.\n",
      "ver-2": "# Overview\n\nStale content.\n",
      "ver-3": "# Overview\n\nConcurrent update content.\n",
    };

    const keysUsed: string[] = [];
    let attempt = 0;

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
      <WikiEvolutionTimeline
        canRestore
        documentId={DOC_ID}
        onClose={onClose}
        onRollbackSettled={onSettled}
        tenantId={TENANT_ID}
        title="Overview"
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
    expect(await within(confirmDialog).findByText(/Concurrent/)).toBeVisible();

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
      <WikiEvolutionTimeline
        canRestore
        documentId={DOC_ID}
        onClose={onClose}
        onRollbackSettled={vi.fn()}
        tenantId={TENANT_ID}
        title="Overview"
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

  it("hides Restore actions when canRestore is false and localizes copy in zh-CN", async () => {
    await act(() => setLanguage("zh-CN"));
    const runtime = createTestTeamHubRuntime();
    const v1 = makeVersion({ id: "ver-1", version_number: 1 });
    const v2 = makeVersion({
      id: "ver-2",
      version_number: 2,
      source_invocation_id: "wiki_rollback_v1",
    });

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
      <WikiEvolutionTimeline
        canRestore={false}
        documentId={DOC_ID}
        onClose={vi.fn()}
        onRollbackSettled={vi.fn()}
        tenantId={TENANT_ID}
        title="Overview"
      />,
    );

    const zh = wikiRollbackZhCN.wikiRollback;
    expect(
      await screen.findByText(zh.restoredFromBadge.replace("{version}", "1")),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: zh.restoreThisVersion }),
    ).toBeNull();
  });

  it("defaults canRestore to false on WikiLivingActions and WikiEvolutionTimeline", async () => {
    const runtime = createTestTeamHubRuntime();
    const v1 = makeVersion({ id: "ver-1", version_number: 1 });
    const v2 = makeVersion({ id: "ver-2", version_number: 2 });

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
      <WikiLivingActions
        documentId={DOC_ID}
        tenantId={TENANT_ID}
        title="Overview"
        updatedAt={v2.created_at}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Version history" }));
    expect(
      await screen.findByRole("heading", { name: "Evolution timeline" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Restore this version" }),
    ).toBeNull();
  });

  it("surfaces content download errors in confirm dialog, disables Restore, and recovers on Retry", async () => {
    const runtime = createTestTeamHubRuntime();
    const v1 = makeVersion({ id: "ver-1", version_number: 1 });
    const v2 = makeVersion({ id: "ver-2", version_number: 2 });

    let failTargetFetch = true;

    runtime.server.on("GET", "/v0/documents/{documentId}/versions", () => ({
      items: [v2, v1],
      page: { has_more: false },
    }));
    runtime.server.on(
      "GET",
      "/v0/document-versions/{documentVersionId}/content",
      ({ params }) => {
        if (params.documentVersionId === v1.id && failTargetFetch) {
          return new Response(
            JSON.stringify({
              error: {
                code: "SERVICE_UNAVAILABLE",
                message: "Artifact store temporarily unavailable",
                request_id: "req-content-503",
              },
            }),
            { status: 503, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          params.documentVersionId === v1.id
            ? "# Overview\n\nRecovered baseline.\n"
            : "# Overview\n\nLatest content.\n",
          { headers: { "content-type": "text/markdown; charset=utf-8" } },
        );
      },
    );

    renderWithProviders(
      runtime,
      <WikiEvolutionTimeline
        canRestore
        documentId={DOC_ID}
        onClose={vi.fn()}
        onRollbackSettled={vi.fn()}
        tenantId={TENANT_ID}
        title="Overview"
      />,
    );

    fireEvent.click(
      await screen.findByRole("button", { name: "Restore this version" }),
    );
    const confirmHeading = await screen.findByRole("heading", {
      name: "Restore version v1?",
    });
    const confirmDialog = confirmHeading.closest("dialog")!;

    const alert = await within(confirmDialog).findByRole("alert");
    expect(alert).toHaveTextContent(
      "Could not load version content for comparison.",
    );
    expect(
      within(confirmDialog).getByRole("button", { name: "Restore version" }),
    ).toBeDisabled();

    failTargetFetch = false;
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "Retry" }),
    );

    await waitFor(() => {
      expect(within(confirmDialog).queryByRole("alert")).toBeNull();
    });
    expect(await within(confirmDialog).findByText(/Recovered/)).toBeVisible();
    expect(
      within(confirmDialog).getByRole("button", { name: "Restore version" }),
    ).toBeEnabled();
  });

  it("clears stale undoError when a new rollbackNotice arrives", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-wiki/documents/{documentId}/versions/{documentVersionId}/rollback",
      () =>
        new Response(
          JSON.stringify({
            error: {
              code: "DOCUMENT_VERSION_CONFLICT",
              message: "Concurrent update prevented undo",
              request_id: "req-undo-fail",
            },
          }),
          { status: 409, headers: { "content-type": "application/json" } },
        ),
    );

    const firstNotice: WikiRollbackNotice = {
      kind: "restored",
      outcome: {
        status: "restored",
        previousVersionId: "ver-2",
        previousVersionNumber: 2,
        restoredFromVersionId: "ver-1",
        restoredFromVersionNumber: 1,
        newVersionId: "ver-3",
        newVersionNumber: 3,
        wikiRevisionId: "rev-3",
      },
    };
    const secondNotice: WikiRollbackNotice = {
      kind: "restored",
      outcome: {
        status: "restored",
        previousVersionId: "ver-4",
        previousVersionNumber: 4,
        restoredFromVersionId: "ver-1",
        restoredFromVersionNumber: 1,
        newVersionId: "ver-5",
        newVersionNumber: 5,
        wikiRevisionId: "rev-5",
      },
    };

    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    const onNoticeChange = vi.fn();

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <WikiRollbackUndoBar
            documentId={DOC_ID}
            notice={firstNotice}
            onNoticeChange={onNoticeChange}
            tenantId={TENANT_ID}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    const undoAlert = await screen.findByRole("alert");
    expect(undoAlert).toHaveTextContent("Concurrent update prevented undo");

    rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <WikiRollbackUndoBar
            documentId={DOC_ID}
            notice={secondNotice}
            onNoticeChange={onNoticeChange}
            tenantId={TENANT_ID}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByText("Restored v1 as v5")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("blocks same-tick double-click in WikiRollbackConfirmDialog under StrictMode and releases the ref lock on error for retry", async () => {
    const runtime = createTestTeamHubRuntime();
    const v1 = {
      ...makeVersion({ id: "ver-1", version_number: 1 }),
      sha256: null as unknown as string,
    };
    const v2 = makeVersion({ id: "ver-2", version_number: 2 });

    let postCalls = 0;
    let resolveFirst!: (response: Response) => void;
    let resolveSecond!: (response: Response) => void;
    const keysUsed: string[] = [];

    runtime.server.on(
      "GET",
      "/v0/document-versions/{documentVersionId}/content",
      ({ params }) =>
        new Response(
          params.documentVersionId === v1.id
            ? "# Overview\n\nBaseline v1.\n"
            : "# Overview\n\nLatest v2.\n",
          { headers: { "content-type": "text/markdown; charset=utf-8" } },
        ),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-wiki/documents/{documentId}/versions/{documentVersionId}/rollback",
      ({ request }) => {
        postCalls += 1;
        keysUsed.push(request.headers.get("Idempotency-Key") ?? "");
        if (postCalls === 1) {
          return new Promise<Response>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return new Promise<Response>((resolve) => {
          resolveSecond = resolve;
        });
      },
    );

    const onSettled = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });

    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <WikiRollbackConfirmDialog
              currentVersion={v2}
              documentId={DOC_ID}
              initialViewMode="engineering"
              onClose={vi.fn()}
              onRefreshVersions={async () => undefined}
              onSettled={onSettled}
              targetVersion={v1}
              tenantId={TENANT_ID}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    expect(await screen.findByText(/Baseline/)).toBeVisible();
    expect(screen.getByText("\u2014")).toBeVisible();
    const restoreButton = screen.getByRole("button", {
      name: "Restore version",
    });

    // Synchronous same-tick double-click must send strictly 1 POST.
    act(() => {
      restoreButton.click();
      restoreButton.click();
    });

    await waitFor(() => expect(postCalls).toBe(1));
    expect(postCalls).toBe(1);
    expect(onSettled).not.toHaveBeenCalled();

    // Fail the first attempt; lock must release cleanly so the user can retry.
    await act(async () => {
      resolveFirst(
        new Response(
          JSON.stringify({
            error: {
              code: "INTERNAL",
              message: "Temporary rollback failure",
              request_id: "req-rb-500",
            },
          }),
          { status: 500, headers: { "content-type": "application/json" } },
        ),
      );
    });

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Temporary rollback failure",
    );
    expect(onSettled).not.toHaveBeenCalled();

    // Second synchronous double-click retries cleanly with strictly 1 additional POST.
    const retryButton = screen.getByRole("button", { name: "Restore version" });
    act(() => {
      retryButton.click();
      retryButton.click();
    });

    await waitFor(() => expect(postCalls).toBe(2));
    expect(postCalls).toBe(2);

    const v3 = makeVersion({
      id: "ver-3",
      version_number: 3,
      base_version_id: "ver-1",
      source_invocation_id: "wiki_rollback_v1",
    });
    await act(async () => {
      resolveSecond(
        new Response(
          JSON.stringify({
            status: "restored",
            version: v3,
            restored_from_version_id: "ver-1",
            restored_from_version_number: 1,
            wiki_revision_id: "rev-3",
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        ),
      );
    });

    await waitFor(() => expect(onSettled).toHaveBeenCalledTimes(1));
    expect(onSettled).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "restored",
        newVersionId: "ver-3",
        newVersionNumber: 3,
      }),
    );
    expect(keysUsed).toHaveLength(2);
    expect(keysUsed[0]).toMatch(/^[A-Za-z0-9._:-]{8,128}$/);
  });

  it("blocks same-tick double-click in WikiRollbackUndoBar under StrictMode, releases lock on error, and rotates Idempotency-Key across distinct notices", async () => {
    const runtime = createTestTeamHubRuntime();
    let postCalls = 0;
    let resolvePending!: (response: Response) => void;
    const keysUsed: string[] = [];

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-wiki/documents/{documentId}/versions/{documentVersionId}/rollback",
      ({ request }) => {
        postCalls += 1;
        keysUsed.push(request.headers.get("Idempotency-Key") ?? "");
        return new Promise<Response>((resolve) => {
          resolvePending = resolve;
        });
      },
    );

    const firstNotice: WikiRollbackNotice = {
      kind: "restored",
      outcome: {
        status: "restored",
        previousVersionId: "ver-2",
        previousVersionNumber: 2,
        restoredFromVersionId: "ver-1",
        restoredFromVersionNumber: 1,
        newVersionId: "ver-3",
        newVersionNumber: 3,
        wikiRevisionId: "rev-3",
      },
    };
    const secondNotice: WikiRollbackNotice = {
      kind: "restored",
      outcome: {
        status: "restored",
        previousVersionId: "ver-4",
        previousVersionNumber: 4,
        restoredFromVersionId: "ver-2",
        restoredFromVersionNumber: 2,
        newVersionId: "ver-5",
        newVersionNumber: 5,
        wikiRevisionId: "rev-5",
      },
    };

    const onNoticeChange = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });

    const { rerender } = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <WikiRollbackUndoBar
              documentId={DOC_ID}
              notice={firstNotice}
              onNoticeChange={onNoticeChange}
              tenantId={TENANT_ID}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    const undoButton = screen.getByRole("button", { name: "Undo" });
    act(() => {
      undoButton.click();
      undoButton.click();
    });

    await waitFor(() => expect(postCalls).toBe(1));
    expect(postCalls).toBe(1);
    expect(onNoticeChange).not.toHaveBeenCalled();

    // Fail the first undo attempt; lock releases cleanly for retry.
    await act(async () => {
      resolvePending(
        new Response(
          JSON.stringify({
            error: {
              code: "INTERNAL",
              message: "Temporary undo error",
              request_id: "req-undo-500",
            },
          }),
          { status: 500, headers: { "content-type": "application/json" } },
        ),
      );
    });

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Temporary undo error",
    );

    // Retry with synchronous double-click -> strictly 1 additional POST.
    const retryUndoButton = screen.getByRole("button", { name: "Undo" });
    act(() => {
      retryUndoButton.click();
      retryUndoButton.click();
    });

    await waitFor(() => expect(postCalls).toBe(2));
    expect(postCalls).toBe(2);

    await act(async () => {
      resolvePending(
        new Response(
          JSON.stringify({
            status: "restored",
            version: makeVersion({ id: "ver-4", version_number: 4 }),
            restored_from_version_id: "ver-2",
            restored_from_version_number: 2,
            wiki_revision_id: "rev-4",
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        ),
      );
    });

    await waitFor(() => expect(onNoticeChange).toHaveBeenCalledTimes(1));
    expect(onNoticeChange).toHaveBeenCalledWith({
      kind: "undone",
      restoredVersionNumber: 4,
    });

    // A distinct notice must rotate to a fresh Idempotency-Key.
    rerender(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <WikiRollbackUndoBar
              documentId={DOC_ID}
              notice={secondNotice}
              onNoticeChange={onNoticeChange}
              tenantId={TENANT_ID}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    const nextUndoButton = screen.getByRole("button", { name: "Undo" });
    act(() => {
      nextUndoButton.click();
      nextUndoButton.click();
    });

    await waitFor(() => expect(postCalls).toBe(3));
    expect(keysUsed[2]).toMatch(/^[A-Za-z0-9._:-]{8,128}$/);
    expect(keysUsed[2]).not.toBe(keysUsed[0]);

    await act(async () => {
      resolvePending(
        new Response(
          JSON.stringify({
            status: "restored",
            version: makeVersion({ id: "ver-6", version_number: 6 }),
            restored_from_version_id: "ver-4",
            restored_from_version_number: 4,
            wiki_revision_id: "rev-6",
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        ),
      );
    });

    await waitFor(() => expect(onNoticeChange).toHaveBeenCalledTimes(2));
  });

  it("ignores stale rollback completion if WikiRollbackConfirmDialog unmounts while in flight under StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const v1 = makeVersion({ id: "ver-1", version_number: 1 });
    const v2 = makeVersion({ id: "ver-2", version_number: 2 });
    let resolveInFlight!: (response: Response) => void;

    runtime.server.on(
      "GET",
      "/v0/document-versions/{documentVersionId}/content",
      () =>
        new Response("# Overview\n\nContent.\n", {
          headers: { "content-type": "text/markdown; charset=utf-8" },
        }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-wiki/documents/{documentId}/versions/{documentVersionId}/rollback",
      () =>
        new Promise<Response>((resolve) => {
          resolveInFlight = resolve;
        }),
    );

    const onSettled = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });

    const { unmount } = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <WikiRollbackConfirmDialog
              currentVersion={v2}
              documentId={DOC_ID}
              onClose={vi.fn()}
              onRefreshVersions={async () => undefined}
              onSettled={onSettled}
              targetVersion={v1}
              tenantId={TENANT_ID}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Restore version" }),
      ).toBeEnabled();
    });

    fireEvent.click(screen.getByRole("button", { name: "Restore version" }));
    await waitFor(() => expect(resolveInFlight).toBeDefined());

    unmount();

    await act(async () => {
      resolveInFlight(
        new Response(
          JSON.stringify({
            status: "restored",
            version: makeVersion({ id: "ver-3", version_number: 3 }),
            restored_from_version_id: "ver-1",
            restored_from_version_number: 1,
            wiki_revision_id: "rev-3",
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        ),
      );
    });

    expect(onSettled).not.toHaveBeenCalled();
  });
});
