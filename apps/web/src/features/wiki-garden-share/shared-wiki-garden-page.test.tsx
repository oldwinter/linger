// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import {
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";

import { SharedWikiGardenPage } from "./shared-wiki-garden-page";

const VALID_TOKEN = `garden_share_${"A".repeat(43)}`;

function renderSharedGarden(runtime: TestTeamHubRuntime, token = VALID_TOKEN) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter initialEntries={[`/s/garden/${token}`]}>
          <Routes>
            <Route element={<SharedWikiGardenPage />} path="/s/garden/:token" />
          </Routes>
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

describe("SharedWikiGardenPage", () => {
  it("renders frozen public snapshot via POST body token, navigates pages/backlinks, and strips raw HTML", async () => {
    const runtime = createTestTeamHubRuntime();
    const seenReads: Array<{ token?: string; page_slug?: string }> = [];

    runtime.server.on(
      "POST",
      "/v0/shared-wiki-garden/read",
      async ({ request }) => {
        expect(new URL(request.url).search).toBe("");
        const body = (await request.json()) as {
          token?: string;
          page_slug?: string;
        };
        seenReads.push(body);
        const slug = body.page_slug ?? "architecture";
        return {
          snapshot: {
            id: "snap_1",
            title: "Architecture Public Garden",
            description: "Curated public notes",
            page_count: 2,
            guide_enabled: false,
            created_at: "2026-12-09T08:00:00Z",
          },
          pages: [
            {
              slug: "architecture",
              title: "Architecture Overview",
              collection: "topics",
              sha256: "a".repeat(64),
              excerpt: "System overview",
            },
            {
              slug: "hybrid-search",
              title: "Hybrid Search",
              collection: "topics",
              sha256: "b".repeat(64),
              excerpt: "Retrieval notes",
            },
          ],
          active_page:
            slug === "hybrid-search"
              ? {
                  slug: "hybrid-search",
                  title: "Hybrid Search",
                  collection: "topics",
                  sanitized_markdown:
                    "# Hybrid Search\n\nVector plus lexical ranking.\n",
                  sha256: "b".repeat(64),
                  backlinks: [
                    {
                      slug: "architecture",
                      title: "Architecture Overview",
                      collection: "topics",
                    },
                  ],
                }
              : {
                  slug: "architecture",
                  title: "Architecture Overview",
                  collection: "topics",
                  sanitized_markdown:
                    '---\ntitle: "Architecture Overview"\n---\n\n# Architecture Overview\n\nSee [Hybrid Search](./hybrid-search.md) and <script>alert(1)</script> [bad](javascript:alert(2)).\n',
                  sha256: "a".repeat(64),
                  backlinks: [],
                },
          graph: {
            nodes: [
              {
                slug: "architecture",
                title: "Architecture Overview",
                collection: "topics",
              },
              {
                slug: "hybrid-search",
                title: "Hybrid Search",
                collection: "topics",
              },
            ],
            edges: [
              {
                source_slug: "architecture",
                target_slug: "hybrid-search",
              },
            ],
          },
        };
      },
    );

    renderSharedGarden(runtime);

    expect(
      await screen.findByRole("heading", {
        name: "Architecture Public Garden",
      }),
    ).toBeTruthy();
    expect(screen.getByText("Public Snapshot Only")).toBeTruthy();
    expect(seenReads[0]).toEqual({ token: VALID_TOKEN });
    // Raw HTML <script> must never become an executable script element.
    expect(document.querySelector("script")).toBeNull();
    // Unsafe javascript: href must never be rendered as an anchor.
    expect(document.querySelector('a[href^="javascript:"]')).toBeNull();

    // Clicking internal Markdown link switches to hybrid-search
    fireEvent.click(screen.getByRole("button", { name: "Hybrid Search" }));
    await screen.findByText("Vector plus lexical ranking.");
    expect(seenReads.at(-1)).toEqual({
      token: VALID_TOKEN,
      page_slug: "hybrid-search",
    });

    // Backlink navigates back to architecture
    expect(screen.getByText("Referenced by")).toBeTruthy();
  });

  it("supports read-only guide panel with clickable citations and Chinese IME Enter guard", async () => {
    const runtime = createTestTeamHubRuntime();
    const seenQuestions: string[] = [];

    runtime.server.on(
      "POST",
      "/v0/shared-wiki-garden/read",
      async ({ request }) => {
        const body = (await request.json()) as { page_slug?: string };
        const slug = body.page_slug ?? "architecture";
        return {
          snapshot: {
            id: "snap_guide",
            title: "Guided Public Garden",
            description: "",
            page_count: 2,
            guide_enabled: true,
            created_at: "2026-12-09T08:00:00Z",
          },
          pages: [
            {
              slug: "architecture",
              title: "Architecture Overview",
              collection: "topics",
              sha256: "a".repeat(64),
            },
            {
              slug: "hybrid-search",
              title: "Hybrid Search",
              collection: "topics",
              sha256: "b".repeat(64),
            },
          ],
          active_page: {
            slug,
            title:
              slug === "hybrid-search"
                ? "Hybrid Search"
                : "Architecture Overview",
            collection: "topics",
            sanitized_markdown:
              slug === "hybrid-search"
                ? "# Hybrid Search\n\nHybrid search details.\n"
                : "# Architecture Overview\n\nOverview body.\n",
            sha256: "a".repeat(64),
            backlinks: [],
          },
          graph: { nodes: [], edges: [] },
        };
      },
    );

    runtime.server.on(
      "POST",
      "/v0/shared-wiki-garden/ask",
      async ({ request }) => {
        const body = (await request.json()) as {
          token?: string;
          question?: string;
        };
        expect(body.token).toBe(VALID_TOKEN);
        seenQuestions.push(body.question ?? "");
        return {
          answer: "Hybrid search combines lexical and semantic signals.",
          grounded: true,
          mode: "model",
          citations: [
            {
              page_slug: "hybrid-search",
              title: "Hybrid Search",
              excerpt: "Hybrid search details.",
            },
          ],
          sandbox_guarantees: [
            "snapshot_only",
            "zero_tools",
            "zero_personal_data",
            "zero_persistence",
          ],
        };
      },
    );

    renderSharedGarden(runtime);
    await screen.findByText("Guided Public Garden");

    fireEvent.click(screen.getByRole("button", { name: "Ask guide" }));
    const input = await screen.findByLabelText(
      "Ask a question about this Public Garden",
    );
    fireEvent.change(input, { target: { value: "How does search work?" } });

    // IME composition (isComposing / keyCode 229) must NOT submit prematurely.
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    expect(seenQuestions).toHaveLength(0);

    // Real Enter submits the question.
    fireEvent.keyDown(input, { key: "Enter", keyCode: 13 });
    await screen.findByText(
      "Hybrid search combines lexical and semantic signals.",
    );
    expect(seenQuestions).toEqual(["How does search work?"]);

    // Clicking structured citation opens the cited snapshot page.
    fireEvent.click(screen.getByRole("button", { name: "Open Hybrid Search" }));
    await screen.findByText("Hybrid search details.");
  });

  it("shows uniform unavailable state for revoked or invalid tokens and localizes in zh-CN", async () => {
    await setLanguage("zh-CN");
    try {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on(
        "POST",
        "/v0/shared-wiki-garden/read",
        () =>
          new Response(
            JSON.stringify({
              error: {
                code: "GARDEN_UNAVAILABLE",
                message: "Public Garden snapshot is unavailable.",
              },
            }),
            {
              status: 404,
              headers: { "content-type": "application/json" },
            },
          ),
      );

      renderSharedGarden(runtime);
      await screen.findByText(zhCN.sharedWikiGarden.unavailableTitle);
      expect(
        screen.getByText(zhCN.sharedWikiGarden.boundaryBadge),
      ).toBeTruthy();
      expect(
        screen.getByText(zhCN.sharedWikiGarden.unavailableBody),
      ).toBeTruthy();
    } finally {
      resetLanguageForTest();
    }
  });
});
