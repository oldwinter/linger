// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubArtifactContent,
  TeamHubDocumentVersion,
} from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";
import {
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";

import { WikiEvolutionTimeline } from "./wiki-evolution-timeline";
import { wikiLivingMessages as m } from "./wiki-living.messages";

function versionItem(
  versionNumber: number,
  createdAt: string,
): TeamHubDocumentVersion {
  return {
    created_at: createdAt,
    created_by: {
      display_name: "Another Me",
      id: "actor-anotherme",
      kind: "agent",
      tenant_id: "tenant-northstar",
    },
    document_id: "document-wiki-1",
    filename: "lingerx.md",
    id: `version-${versionNumber}`,
    media_type: "text/markdown",
    representation_format: "markdown",
    sha256: `${versionNumber}`.repeat(64).slice(0, 64),
    size_bytes: 256 * versionNumber,
    source: "wiki_page",
    version_number: versionNumber,
  };
}

function artifact(text: string): TeamHubArtifactContent {
  return {
    blob: new Blob([text]),
    mediaType: "text/markdown",
    sha256: "a".repeat(64),
  };
}

function renderTimeline(
  runtime: TestTeamHubRuntime,
  options: { canRestore?: boolean; onClose?: () => void } = {},
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <WikiEvolutionTimeline
            canRestore={options.canRestore}
            documentId="document-wiki-1"
            onClose={options.onClose ?? vi.fn()}
            tenantId="tenant-northstar"
            title="LingerX"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </StrictMode>,
  );
}

describe("WikiEvolutionTimeline", () => {
  it("lists retained versions, renders inline and side-by-side diffs, and extracts Change Log", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/documents/{documentId}/versions", () => ({
      items: [
        versionItem(3, "2026-12-06T08:00:00Z"),
        versionItem(2, "2026-12-05T08:00:00Z"),
        versionItem(1, "2026-12-04T08:00:00Z"),
      ],
      page: { has_more: false },
    }));

    const contents: Record<string, string> = {
      "version-1": [
        "# LingerX",
        "",
        "- Release: v0.3.1",
        "",
        "## Change Log",
        "- 2026-12-04: Initial project page",
      ].join("\n"),
      "version-2": [
        "# LingerX",
        "",
        "- Release: v0.3.2",
        "",
        "## Change Log",
        "- 2026-12-05: Shipped v0.3.2",
      ].join("\n"),
      "version-3": [
        "# LingerX",
        "",
        "- Release: v0.3.3",
        "- Added Living Actions",
        "",
        "## Change Log",
        "- 2026-12-06: Shipped v0.3.3 and Wiki evolution plan",
      ].join("\n"),
    };
    vi.spyOn(runtime.client, "downloadDocumentVersion").mockImplementation(
      async (versionId) => artifact(contents[versionId] ?? ""),
    );

    renderTimeline(runtime);

    // Defaults to comparing v2 -> v3.
    expect(
      await screen.findByText(/Shipped v0\.3\.3 and Wiki evolution plan/),
    ).toBeInTheDocument();
    expect(screen.getByText(translate(m.latestBadge))).toBeInTheDocument();

    const diffRegion = screen.getByRole("region", {
      name: translate(m.diffRegionLabel),
    });
    expect(diffRegion.textContent).toContain("Added Living Actions");
    expect(diffRegion.querySelector('[data-diff-kind="added"]')).not.toBeNull();
    expect(
      diffRegion.querySelector('[data-diff-kind="removed"]'),
    ).not.toBeNull();

    // Switch to side-by-side split view.
    fireEvent.click(
      screen.getByRole("button", { name: translate(m.viewModeSplit) }),
    );
    expect(
      screen.getByText(translate(m.baseColumnHeading, { version: "v2" })),
    ).toBeInTheDocument();
    expect(
      screen.getByText(translate(m.targetColumnHeading, { version: "v3" })),
    ).toBeInTheDocument();

    // Click v1 in the timeline rail to compare v1 -> v3.
    const v1Button = screen.getByRole("button", { name: /v1/i });
    fireEvent.click(v1Button);
    await waitFor(() => {
      expect(
        screen.getByText(translate(m.baseColumnHeading, { version: "v1" })),
      ).toBeInTheDocument();
    });
    expect(
      screen.getByRole("region", { name: translate(m.diffRegionLabel) })
        .textContent,
    ).toContain("v0.3.1");
  });

  it("handles single-version Wiki pages gracefully without erroring", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/documents/{documentId}/versions", () => ({
      items: [versionItem(1, "2026-12-04T08:00:00Z")],
      page: { has_more: false },
    }));
    vi.spyOn(runtime.client, "downloadDocumentVersion").mockResolvedValue(
      artifact("# Solo Page\n\nFirst published revision.\n"),
    );

    renderTimeline(runtime);

    expect(
      await screen.findByText(translate(m.singleVersionNotice)),
    ).toBeInTheDocument();
    expect(
      await screen.findByText(/First published revision\./),
    ).toBeInTheDocument();
  });

  it("sanitizes null or malformed version items, renders fallback author for created_by: null, and opens rollback confirm cleanly in StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    const validVersion = versionItem(1, "2026-12-04T08:00:00Z");
    const nullAuthorVersion = {
      ...versionItem(2, "2026-12-05T08:00:00Z"),
      created_by: null,
      id: "v-null-author",
      sha256: null,
      size_bytes: null,
      summary: null,
    } as unknown as TeamHubDocumentVersion;

    runtime.server.on(
      "GET",
      "/v0/documents/{documentId}/versions",
      () =>
        new Response(
          JSON.stringify({
            items: [
              null,
              undefined,
              "malformed",
              { id: "   ", version_number: 99 },
              nullAuthorVersion,
              validVersion,
            ],
            page: { has_more: false },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );

    vi.spyOn(runtime.client, "downloadDocumentVersion").mockImplementation(
      async (versionId) =>
        artifact(
          versionId === "v-null-author"
            ? "# LingerX\n\nVersion with null author.\n"
            : "# LingerX\n\nBaseline version.\n",
        ),
    );

    renderTimeline(runtime, { canRestore: true });

    expect(await screen.findByText("2 retained versions")).toBeInTheDocument();
    expect(screen.getByText("Unknown author")).toBeInTheDocument();
    expect(screen.queryByText(/null B|NaN KB/i)).toBeNull();
    expect(screen.getByText(/Another Me/)).toBeInTheDocument();

    // Opening the rollback confirm dialog on the non-latest version works cleanly.
    const restoreButton = screen.getByRole("button", {
      name: "Restore this version",
    });
    fireEvent.click(restoreButton);
    expect(
      await screen.findByRole("heading", { name: "Restore version v1?" }),
    ).toBeVisible();
  });

  it("renders empty state cleanly when versions items payload is null or contains only null entries", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/documents/{documentId}/versions",
      () =>
        new Response(
          JSON.stringify({
            items: [null, {}],
            page: { has_more: false },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );

    renderTimeline(runtime);

    expect(
      await screen.findByText(translate(m.noVersions)),
    ).toBeInTheDocument();
  });
});
