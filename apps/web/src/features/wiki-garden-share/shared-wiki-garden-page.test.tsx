// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { describe, expect, it, vi } from "vitest";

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

    // Clicking internal Markdown link switches to hybrid-search and scrolls article back to top.
    const mainEl = screen.getByRole("main");
    const scrollIntoView = vi.fn();
    mainEl.scrollIntoView = scrollIntoView;
    fireEvent.click(screen.getByRole("button", { name: "Hybrid Search" }));
    await screen.findByText("Vector plus lexical ranking.");
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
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

  it("shows starter chips derived from loaded public pages and submits immediately on click", async () => {
    const runtime = createTestTeamHubRuntime();
    const seenQuestions: string[] = [];

    runtime.server.on("POST", "/v0/shared-wiki-garden/read", () => ({
      snapshot: {
        id: "snap_starters",
        title: "Starter Public Garden",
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
        slug: "architecture",
        title: "Architecture Overview",
        collection: "topics",
        sanitized_markdown: "# Architecture Overview\n\nOverview body.\n",
        sha256: "a".repeat(64),
        backlinks: [],
      },
      graph: { nodes: [], edges: [] },
    }));

    runtime.server.on(
      "POST",
      "/v0/shared-wiki-garden/ask",
      async ({ request }) => {
        const body = (await request.json()) as { question?: string };
        seenQuestions.push(body.question ?? "");
        return {
          answer: "This snapshot covers architecture and hybrid search.",
          grounded: true,
          mode: "model",
          citations: [
            {
              page_slug: "architecture",
              title: "Architecture Overview",
              excerpt: "Overview body.",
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
    await screen.findByText("Starter Public Garden");

    fireEvent.click(screen.getByRole("button", { name: "Ask guide" }));

    const overviewChip = await screen.findByRole("button", {
      name: "What is this Public Garden about?",
    });
    expect(overviewChip.className).toContain("min-h-11");
    // Guide panel renders order-first on <lg mobile viewports and receives focus.
    const guideSection = screen.getByRole("region", {
      name: "Public Garden guide",
    });
    expect(guideSection.className).toContain("order-first");
    expect(guideSection.className).toContain("lg:order-none");
    expect(document.activeElement).toBe(
      screen.getByLabelText("Ask a question about this Public Garden"),
    );
    expect(
      screen.getByRole("button", { name: "Summarize Architecture Overview" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Summarize Hybrid Search" }),
    ).toBeTruthy();

    fireEvent.click(overviewChip);
    await screen.findByText(
      "This snapshot covers architecture and hybrid search.",
    );
    expect(seenQuestions).toEqual(["What is this Public Garden about?"]);
    expect(
      screen.queryByRole("button", {
        name: "What is this Public Garden about?",
      }),
    ).toBeNull();
  });

  it("renders localized zh-CN out_of_scope refusal instead of hardcoded backend English", async () => {
    await setLanguage("zh-CN");
    try {
      const runtime = createTestTeamHubRuntime();
      const rawBackendEnglish =
        "This question is outside the published pages of this Public Garden snapshot, so I cannot answer it from the available content.";

      runtime.server.on("POST", "/v0/shared-wiki-garden/read", () => ({
        snapshot: {
          id: "snap_zh_oos",
          title: "Zh Public Garden",
          description: "",
          page_count: 1,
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
        ],
        active_page: {
          slug: "architecture",
          title: "Architecture Overview",
          collection: "topics",
          sanitized_markdown: "# Architecture Overview\n\nOverview body.\n",
          sha256: "a".repeat(64),
          backlinks: [],
        },
        graph: { nodes: [], edges: [] },
      }));

      runtime.server.on("POST", "/v0/shared-wiki-garden/ask", () => ({
        answer: rawBackendEnglish,
        grounded: false,
        mode: "out_of_scope",
        citations: [],
        sandbox_guarantees: [
          "snapshot_only",
          "zero_tools",
          "zero_personal_data",
          "zero_persistence",
        ],
      }));

      renderSharedGarden(runtime);
      await screen.findByText("Zh Public Garden");

      fireEvent.click(
        screen.getByRole("button", {
          name: zhCN.sharedWikiGarden.guideToggleOpen,
        }),
      );
      const input = await screen.findByLabelText(
        zhCN.sharedWikiGarden.guideInputLabel,
      );
      fireEvent.change(input, { target: { value: "Tokyo weather" } });
      fireEvent.click(
        screen.getByRole("button", { name: zhCN.sharedWikiGarden.guideSend }),
      );

      await screen.findByText(zhCN.sharedWikiGarden.guideOutOfScopeAnswer);
      expect(
        screen.getByText(zhCN.sharedWikiGarden.guideModeOutOfScopeBadge),
      ).toBeTruthy();
      expect(screen.queryByText(rawBackendEnglish)).toBeNull();
    } finally {
      resetLanguageForTest();
    }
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

  it("blocks ./.. traversal URLs and non-HTTPS images while enforcing no-referrer lazy HTTPS images", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("POST", "/v0/shared-wiki-garden/read", () => ({
      snapshot: {
        id: "snap_img_sec",
        title: "Image Security Garden",
        description: "",
        page_count: 1,
        guide_enabled: false,
        created_at: "2026-12-09T08:00:00Z",
      },
      pages: [
        {
          slug: "architecture",
          title: "Architecture",
          collection: "topics",
          sha256: "a".repeat(64),
        },
      ],
      active_page: {
        slug: "architecture",
        title: "Architecture",
        collection: "topics",
        sanitized_markdown: [
          "# Architecture",
          "",
          "Traversal img: ![Traversal](./../../v0/tenants)",
          "Relative md img: ![RelMd](./architecture.md)",
          "HTTP img: ![InsecureHttp](http://example.com/pixel.png)",
          "Traversal link: [BadTraversal](./../../v0/tenants)",
          "Safe HTTPS img: ![Diagram](https://example.com/diagram.png)",
        ].join("\n"),
        sha256: "a".repeat(64),
        backlinks: [],
      },
      graph: { nodes: [], edges: [] },
    }));

    renderSharedGarden(runtime);
    await screen.findByText("Image Security Garden");

    const imgs = Array.from(document.querySelectorAll("img"));
    expect(imgs).toHaveLength(1);
    expect(imgs[0]?.getAttribute("src")).toBe(
      "https://example.com/diagram.png",
    );
    expect(imgs[0]?.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(imgs[0]?.getAttribute("loading")).toBe("lazy");

    // Traversal link must NOT render an anchor with ./.. href.
    const badAnchors = Array.from(document.querySelectorAll("a")).filter((a) =>
      (a.getAttribute("href") ?? "").includes(".."),
    );
    expect(badAnchors).toHaveLength(0);
    expect(screen.getByText("BadTraversal")).toBeTruthy();
  });

  it("survives null sanitized_markdown, renders same-page heading anchors with ids, and preserves inline backtick Obsidian links (#1099)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "POST",
      "/v0/shared-wiki-garden/read",
      async ({ request }) => {
        const body = (await request.json()) as { page_slug?: string };
        const slug = body.page_slug ?? "null-page";
        return {
          snapshot: {
            id: "snap_md_edge",
            title: "Markdown Edge Garden",
            description: "",
            page_count: 2,
            guide_enabled: false,
            created_at: "2026-12-09T08:00:00Z",
          },
          pages: [
            {
              slug: "null-page",
              title: "Null Markdown Page",
              collection: "topics",
              sha256: "a".repeat(64),
            },
            {
              slug: "design-notes",
              title: "Design Notes",
              collection: "topics",
              sha256: "b".repeat(64),
            },
          ],
          active_page:
            slug === "design-notes"
              ? {
                  slug: "design-notes",
                  title: "Design Notes",
                  collection: "topics",
                  sanitized_markdown: [
                    "# Design Notes",
                    "",
                    "Jump to [Details Section](#details-section) or open [[null-page]].",
                    "",
                    "Literal syntax: `[[design-notes]]` and `` `[[null-page]]` ``.",
                    "",
                    "## Details Section",
                    "",
                    "First details block.",
                    "",
                    "## Details Section",
                    "",
                    "Second details block.",
                  ].join("\n"),
                  sha256: "b".repeat(64),
                  backlinks: [],
                }
              : {
                  slug: "null-page",
                  title: "Null Markdown Page",
                  collection: "topics",
                  sanitized_markdown: null as unknown as string,
                  sha256: "a".repeat(64),
                  backlinks: [],
                },
          graph: { nodes: [], edges: [] },
        };
      },
    );

    renderSharedGarden(runtime);
    expect(await screen.findByText("Markdown Edge Garden")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Design Notes/ }));
    await screen.findByText("First details block.");

    // In-page anchor link has no target="_blank" and matches heading id.
    const anchor = screen.getByRole("link", { name: "Details Section" });
    expect(anchor.getAttribute("href")).toBe("#details-section");
    expect(anchor.getAttribute("target")).toBeNull();
    expect(anchor.getAttribute("rel")).toBeNull();

    const headings = screen.getAllByRole("heading", {
      level: 2,
      name: "Details Section",
    });
    expect(headings).toHaveLength(2);
    expect(headings[0]?.getAttribute("id")).toBe("details-section");
    expect(headings[1]?.getAttribute("id")).toBe("details-section-1");

    // Inline code backticks preserve literal Obsidian [[slug]] syntax verbatim.
    const inlineCodes = Array.from(document.querySelectorAll("code")).map(
      (node) => node.textContent,
    );
    expect(inlineCodes).toContain("[[design-notes]]");
    expect(inlineCodes).toContain("`[[null-page]]`");
    expect(inlineCodes.join(" ")).not.toContain("./design-notes.md");

    // Prose Obsidian link still renders as an internal button.
    expect(
      screen.getByRole("button", { name: "null-page" }),
    ).toBeInTheDocument();
  });

  it("omits out_of_scope empty answers from Guide follow-up history and preserves loaded garden with retry on page-switch HTTP 500 (#1099)", async () => {
    const runtime = createTestTeamHubRuntime();
    let failSecondPage = true;
    const seenHistories: Array<unknown> = [];

    runtime.server.on(
      "POST",
      "/v0/shared-wiki-garden/read",
      async ({ request }) => {
        const body = (await request.json()) as { page_slug?: string };
        const slug = body.page_slug ?? "architecture";
        if (slug === "hybrid-search" && failSecondPage) {
          return new Response(
            JSON.stringify({
              error: { code: "INTERNAL", message: "Transient read failure" },
            }),
            { headers: { "content-type": "application/json" }, status: 500 },
          );
        }
        return {
          snapshot: {
            id: "snap_resilient",
            title: "Resilient Garden",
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
          active_page:
            slug === "hybrid-search"
              ? {
                  slug: "hybrid-search",
                  title: "Hybrid Search",
                  collection: "topics",
                  sanitized_markdown:
                    "# Hybrid Search\n\nRecovered search page body.\n",
                  sha256: "b".repeat(64),
                  backlinks: [],
                }
              : {
                  slug: "architecture",
                  title: "Architecture Overview",
                  collection: "topics",
                  sanitized_markdown:
                    "# Architecture Overview\n\nStill visible during transient errors.\n",
                  sha256: "a".repeat(64),
                  backlinks: [],
                },
          graph: { nodes: [], edges: [] },
        };
      },
    );

    let askCall = 0;
    runtime.server.on(
      "POST",
      "/v0/shared-wiki-garden/ask",
      async ({ request }) => {
        askCall++;
        const body = (await request.json()) as {
          history?: Array<{ content: string; role: string }>;
          question?: string;
        };
        seenHistories.push(body.history);
        if (
          Array.isArray(body.history) &&
          body.history.some((entry) => !entry.content?.trim())
        ) {
          return new Response(
            JSON.stringify({
              error: { code: "BAD_REQUEST", message: "Empty history entry" },
            }),
            { headers: { "content-type": "application/json" }, status: 400 },
          );
        }
        if (askCall === 1) {
          return {
            answer: "",
            citations: [],
            grounded: false,
            mode: "out_of_scope",
            sandbox_guarantees: ["snapshot_only"],
          };
        }
        return {
          answer: "Architecture overview explains the core layout.",
          citations: [],
          grounded: true,
          mode: "model",
          sandbox_guarantees: ["snapshot_only"],
        };
      },
    );

    renderSharedGarden(runtime);
    await screen.findByText("Still visible during transient errors.");

    // 1. Guide out_of_scope empty answer followed by a second question succeeds without HTTP 400.
    fireEvent.click(screen.getByRole("button", { name: "Ask guide" }));
    const input = await screen.findByLabelText(
      "Ask a question about this Public Garden",
    );
    fireEvent.change(input, { target: { value: "Off-topic weather?" } });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    await screen.findByText("Outside snapshot");

    fireEvent.change(input, { target: { value: "Summarize architecture" } });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    await screen.findByText("Architecture overview explains the core layout.");
    expect(seenHistories).toEqual([undefined, undefined]);

    // 2. Page switch HTTP 500 preserves loaded garden + offers working Retry button.
    fireEvent.click(screen.getByRole("button", { name: /Hybrid Search/ }));
    expect(
      await screen.findByText(
        "Could not load that page right now. Showing the last loaded page.",
      ),
    ).toBeTruthy();
    expect(screen.getByText("Resilient Garden")).toBeTruthy();
    expect(
      screen.getByText("Still visible during transient errors."),
    ).toBeTruthy();

    failSecondPage = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("Recovered search page body.");
  });

  it("renders pages with null title/collection safely and guards rapid double-click Guide prompts (#1307)", async () => {
    const runtime = createTestTeamHubRuntime();
    let askCalls = 0;
    let resolveFirstAsk!: (value: {
      answer: string;
      citations: [];
      grounded: boolean;
      mode: "model";
      sandbox_guarantees: string[];
    }) => void;

    runtime.server.on("POST", "/v0/shared-wiki-garden/read", () => ({
      snapshot: {
        id: "snap_null_title",
        title: "Null-Safe Public Garden",
        description: null,
        page_count: 2,
        guide_enabled: true,
        created_at: "2026-12-09T08:00:00Z",
      },
      pages: [
        {
          slug: "untitled-note",
          title: null,
          collection: null,
          sha256: "a".repeat(64),
          excerpt: null,
        },
        {
          slug: "architecture",
          title: "Architecture",
          collection: "topics",
          sha256: "b".repeat(64),
          excerpt: "Core design",
        },
      ],
      active_page: {
        slug: "untitled-note",
        title: null,
        collection: null,
        sanitized_markdown: "# Untitled\n\nBody text.",
        sha256: "a".repeat(64),
        backlinks: [null, { slug: "architecture", title: null }],
      },
      graph: { nodes: [], edges: [] },
    }));

    runtime.server.on("POST", "/v0/shared-wiki-garden/ask", async () => {
      askCalls += 1;
      if (askCalls === 1) {
        return await new Promise<{
          answer: string;
          citations: [];
          grounded: boolean;
          mode: "model";
          sandbox_guarantees: string[];
        }>((resolve) => {
          resolveFirstAsk = resolve;
        });
      }
      return {
        answer: "Second answer.",
        citations: [],
        grounded: true,
        mode: "model",
        sandbox_guarantees: ["snapshot_only"],
      };
    });

    renderSharedGarden(runtime);

    expect(
      await screen.findByRole("heading", { name: "Null-Safe Public Garden" }),
    ).toBeTruthy();
    expect(screen.getAllByText("untitled-note").length).toBeGreaterThan(0);

    // Filtering pages with null title/collection/excerpt must not throw.
    const filterInput = screen.getByRole("searchbox");
    fireEvent.change(filterInput, { target: { value: "arch" } });
    expect(screen.getByRole("button", { name: /Architecture/ })).toBeTruthy();

    // Open Guide and rapidly double-click the starter prompt in one tick.
    fireEvent.click(screen.getByRole("button", { name: "Ask guide" }));
    const overviewPrompt = await screen.findByRole("button", {
      name: "What is this Public Garden about?",
    });
    fireEvent.click(overviewPrompt);
    fireEvent.click(overviewPrompt);
    await vi.waitFor(() => expect(askCalls).toBe(1));
    expect(askCalls).toBe(1);

    resolveFirstAsk({
      answer: "First answer.",
      citations: [],
      grounded: true,
      mode: "model",
      sandbox_guarantees: ["snapshot_only"],
    });
    await screen.findByText("First answer.");

    // Lock releases after settlement so a follow-up question succeeds.
    const askInput = screen.getByLabelText(
      "Ask a question about this Public Garden",
    );
    fireEvent.change(askInput, { target: { value: "Follow up" } });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    await screen.findByText("Second answer.");
    expect(askCalls).toBe(2);
  });
});
