import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { expect, it, onTestFinished, vi } from "vitest";

import type { WikiGraphNode } from "@/features/memory/wiki-graph-model";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import {
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";

import { WikiConnectionsPanel } from "./wiki-connections-panel";
import { wikiMessages as m } from "./wiki.messages";
import { serveWikiDocuments, wikiDocument } from "./wiki.test-support";

function graphNode(
  id: string,
  title: string,
  links: string[] = [],
  backlinks: string[] = [],
): WikiGraphNode {
  return {
    backlinks,
    body: "",
    category: "Project",
    description: "",
    id,
    links,
    size: 1,
    tags: [],
    title,
  };
}

function pageDocument(id: string, pageKey: string) {
  const document = wikiDocument(id, `${id}.md`, "wiki_page");
  document.from[0]!.page_key = pageKey;
  return document;
}

function serveGraph(runtime: TestTeamHubRuntime, nodes: WikiGraphNode[]) {
  return vi
    .spyOn(runtime.client, "getPersonalKnowledgeGraphVisualization")
    .mockResolvedValue(
      `const graph=${JSON.stringify({ edges: [], nodes, types: [] })};\n`,
    );
}

function renderPanel(
  runtime: TestTeamHubRuntime,
  pageKey: string,
  documentId?: string,
) {
  const router = createMemoryRouter(
    [
      {
        path: "/",
        element: (
          <WikiConnectionsPanel
            documentId={documentId}
            pageKey={pageKey}
            tenantId="tenant-northstar"
          />
        ),
      },
    ],
    { initialEntries: ["/"] },
  );
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

it("renders semantic related recommendations, excludes explicit links, and shows similarity + summary", async () => {
  const runtime = createTestTeamHubRuntime();
  serveWikiDocuments(runtime).mockResolvedValue({
    items: [
      pageDocument("doc-alpha", "projects/alpha.md"),
      pageDocument("doc-bob", "contacts/bob.md"),
      pageDocument("doc-adr", "decisions/adr-001.md"),
    ],
    page: { has_more: false },
  });
  serveGraph(runtime, [
    graphNode("projects/alpha", "Alpha", ["contacts/bob"]),
    graphNode("contacts/bob", "Bob"),
  ]);
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/personal-wiki/documents/{documentId}/related",
    () => ({
      items: [
        {
          collection: "contacts",
          document_id: "doc-bob",
          match_mode: "semantic" as const,
          page_key: "contacts/bob.md",
          similarity: 0.94,
          summary: "Already linked explicitly",
          title: "Bob",
        },
        {
          collection: "decisions",
          document_id: "doc-adr",
          match_mode: "semantic" as const,
          page_key: "decisions/adr-001.md",
          similarity: 0.87,
          summary: "Shared unified memory cache tradeoffs on 24 GB Macs.",
          title: "ADR-001 Cache Budget",
        },
      ],
      mode: "semantic" as const,
      source_page_key: "projects/alpha.md",
    }),
  );

  renderPanel(runtime, "projects/alpha", "doc-alpha");

  const section = await screen.findByRole("region", {
    name: translate(m.semanticRelatedPages),
  });
  expect(
    within(section).getByRole("link", { name: /ADR-001 Cache Budget/ }),
  ).toHaveAttribute("href", "/t/tenant-northstar/documents/doc-adr");
  expect(
    within(section).getByText(
      "Shared unified memory cache tradeoffs on 24 GB Macs.",
    ),
  ).toBeVisible();
  expect(
    within(section).getByText(translate(m.similarityPercent, { percent: 87 })),
  ).toBeVisible();
  expect(
    within(section).getByText(translate(m.semanticRelatedBadge)),
  ).toBeVisible();
  // Explicitly linked Bob must be deduplicated out of the semantic panel.
  expect(within(section).queryByRole("link", { name: /Bob/ })).toBeNull();
});

it("still displays semantic related pages for an orphan Wiki page with no explicit links", async () => {
  const runtime = createTestTeamHubRuntime();
  serveWikiDocuments(runtime).mockResolvedValue({
    items: [
      pageDocument("doc-orphan", "topics/orphan.md"),
      pageDocument("doc-omlx", "topics/omlx.md"),
    ],
    page: { has_more: false },
  });
  serveGraph(runtime, []);
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/personal-wiki/documents/{documentId}/related",
    () => ({
      items: [
        {
          collection: "topics",
          document_id: "doc-omlx",
          match_mode: "lexical" as const,
          page_key: "topics/omlx.md",
          similarity: 0.71,
          summary: "Shared local inference topics.",
          title: "oMLX Architecture",
        },
      ],
      mode: "lexical" as const,
      source_page_key: "topics/orphan.md",
    }),
  );

  renderPanel(runtime, "topics/orphan", "doc-orphan");

  const section = await screen.findByRole("region", {
    name: translate(m.semanticRelatedPages),
  });
  expect(
    within(section).getByText(translate(m.lexicalRelatedBadge)),
  ).toBeVisible();
  expect(
    within(section).getByRole("link", { name: /oMLX Architecture/ }),
  ).toBeVisible();
});

it("localizes semantic related panel labels in Simplified Chinese", async () => {
  await setLanguage("zh-CN");
  onTestFinished(() => resetLanguageForTest());
  const runtime = createTestTeamHubRuntime();
  serveWikiDocuments(runtime).mockResolvedValue({
    items: [
      pageDocument("doc-alpha", "projects/alpha.md"),
      pageDocument("doc-omlx", "topics/omlx.md"),
    ],
    page: { has_more: false },
  });
  serveGraph(runtime, []);
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/personal-wiki/documents/{documentId}/related",
    () => ({
      items: [
        {
          collection: "topics",
          document_id: "doc-omlx",
          match_mode: "semantic" as const,
          page_key: "topics/omlx.md",
          similarity: 0.86,
          summary: "Local prefix caching notes.",
          title: "oMLX",
        },
      ],
      mode: "semantic" as const,
      source_page_key: "projects/alpha.md",
    }),
  );

  renderPanel(runtime, "projects/alpha", "doc-alpha");

  await waitFor(() =>
    expect(screen.getByText(zhCN.wiki.semanticRelatedPages)).toBeVisible(),
  );
  expect(screen.getByText(zhCN.wiki.semanticRelatedBadge)).toBeVisible();
});

it("renders safely when related items have null collection, summary, title, or Go nil-slice items", async () => {
  const runtime = createTestTeamHubRuntime();
  serveWikiDocuments(runtime).mockResolvedValue({
    items: [
      pageDocument("doc-alpha", "projects/alpha.md"),
      pageDocument("doc-null", "topics/null-fields.md"),
    ],
    page: { has_more: false },
  });
  serveGraph(runtime, []);
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/personal-wiki/documents/{documentId}/related",
    () => ({
      items: [
        null,
        {
          collection: null,
          document_id: "doc-missing-key",
          match_mode: null,
          page_key: null,
          similarity: null,
          summary: null,
          title: null,
        },
        {
          collection: null,
          document_id: "doc-null",
          match_mode: null,
          page_key: "topics/null-fields.md",
          similarity: null,
          summary: null,
          title: null,
        },
      ],
      mode: "lexical" as const,
      source_page_key: "projects/alpha.md",
    }),
  );

  renderPanel(runtime, "projects/alpha", "doc-alpha");

  const section = await screen.findByRole("region", {
    name: translate(m.semanticRelatedPages),
  });
  const link = within(section).getByRole("link", {
    name: /topics\/null-fields\.md/,
  });
  expect(link).toHaveAttribute(
    "href",
    "/t/tenant-northstar/documents/doc-null",
  );
  expect(within(section).getByText(translate(m.otherPages))).toBeVisible();
});

it("renders nothing without crashing when related items is null", async () => {
  const runtime = createTestTeamHubRuntime();
  serveWikiDocuments(runtime).mockResolvedValue({
    items: [pageDocument("doc-alpha", "projects/alpha.md")],
    page: { has_more: false },
  });
  serveGraph(runtime, []);
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/personal-wiki/documents/{documentId}/related",
    () => ({
      items: null,
      mode: "semantic" as const,
      source_page_key: "projects/alpha.md",
    }),
  );

  renderPanel(runtime, "projects/alpha", "doc-alpha");

  await waitFor(() =>
    expect(
      screen.queryByRole("region", {
        name: translate(m.semanticRelatedPages),
      }),
    ).toBeNull(),
  );
});
