import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ToastViewport } from "@/components/ui/toast";
import { setLanguage } from "@/i18n/language";
import { LibraryLayout } from "@/features/library/library-layout";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";
import {
  loggedInWikiRuntime,
  serveWikiDocuments,
  wikiDocument,
} from "./wiki.test-support";
import { WikiCollectionPage } from "./wiki-collection-page";
import { WikiGraphPage } from "@/features/memory/wiki-graph-page";
import { filterWikiGraph, wikiPageKey } from "./wiki-display-state";
import type { WikiGraphData } from "@/features/memory/wiki-graph-model";
import type { TeamHubPersonalProfileDocument } from "@/features/teamhub/teamhub-types";
import { teamHubIdentityQueryKey } from "@/features/rooms/room-queries";
import { translate } from "@/i18n/language";
import { readRecentWikiPages, writeRecentWikiPages } from "./recent-wiki-pages";
import { wikiMessages as m } from "./wiki.messages";

// Exercise Profile navigation and content with the real renderer, independently
// of the test server's first transform of the lazy Profile module.
beforeAll(async () => {
  await import("./wiki-profile-page");
}, 120_000);

let hasSavedClipboardDescriptor = false;
let originalClipboardDescriptor: PropertyDescriptor | undefined;

function restoreClipboard() {
  if (!hasSavedClipboardDescriptor) return;
  if (originalClipboardDescriptor) {
    Object.defineProperty(navigator, "clipboard", originalClipboardDescriptor);
  } else {
    Reflect.deleteProperty(navigator, "clipboard");
  }
  hasSavedClipboardDescriptor = false;
  originalClipboardDescriptor = undefined;
}

afterEach(() => {
  window.localStorage.clear();
  restoreClipboard();
  Reflect.deleteProperty(document, "execCommand");
  vi.restoreAllMocks();
});
const bodies: Record<string, string> = {
  "projects/alpha": "# Alpha notes\n\nA calm overview of the migration.",
  "projects/beta": "## Beta notes\n\nNorthwind delivery plan.",
};
const graph: WikiGraphData = {
  types: ["Project"],
  nodes: ["projects/alpha", "projects/beta"].map((id) => ({
    id,
    title: id,
    category: "Project",
    description: "",
    tags: [],
    body: bodies[id] ?? "",
    size: 1,
    links: ["projects/alpha"],
    backlinks: ["projects/beta"],
  })),
  edges: [{ source: "projects/alpha", target: "projects/beta" }],
};
const emptyModule = { overview: "", points: [] };
function profileDocument(
  overrides: Partial<TeamHubPersonalProfileDocument> = {},
): TeamHubPersonalProfileDocument {
  return {
    name: "Jenny Bin",
    background: {
      overview: "Existing personal profile",
      points: [],
      timeline: [],
    },
    communication_style: emptyModule,
    working_style: emptyModule,
    preferences: emptyModule,
    writing_style: emptyModule,
    ...overrides,
  };
}
const moduleHeadings = [
  "Background",
  "Communication style",
  "Working style",
  "Preferences",
  "Writing style",
];
function stubClipboard(write: () => Promise<void>) {
  if (!hasSavedClipboardDescriptor) {
    originalClipboardDescriptor = Object.getOwnPropertyDescriptor(
      navigator,
      "clipboard",
    );
    hasSavedClipboardDescriptor = true;
  }
  const writeText = vi.fn(write);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
    writable: true,
  });
  return writeText;
}

async function setup(
  initial = "/t/tenant-northstar/library/wiki",
  profile = profileDocument(),
  pageKeys: Record<string, string> = {},
  profileResponse?: object,
  documentsPending = false,
  existingRuntime?: Awaited<ReturnType<typeof loggedInWikiRuntime>>,
) {
  const runtime = existingRuntime ?? (await loggedInWikiRuntime());
  const pages = ["alpha", "beta"].map((id) => {
    const page = wikiDocument(id, id, "wiki_page");
    page.from[0]!.page_key = pageKeys[id] ?? `projects/${id}.md`;
    return page;
  });
  const documents = serveWikiDocuments(runtime);
  if (documentsPending) {
    documents.mockReturnValue(new Promise<never>(() => {}));
  } else {
    documents.mockResolvedValue({ items: pages, page: { has_more: false } });
  }
  runtime.server.on(
    "GET",
    "/v0/documents/{documentId}",
    ({ params }) => pages.find((page) => page.id === params.documentId)!,
  );
  vi.spyOn(runtime.client, "getPersonalProfile").mockResolvedValue(
    (profileResponse ?? { current: { profile } }) as Awaited<
      ReturnType<typeof runtime.client.getPersonalProfile>
    >,
  );
  vi.spyOn(
    runtime.client,
    "getPersonalKnowledgeGraphVisualization",
  ).mockResolvedValue(`const graph=${JSON.stringify(graph)};\n`);
  const router = createMemoryRouter(
    [
      {
        element: <LibraryLayout />,
        children: [
          {
            path: "/t/:tenantId/library/wiki/:collection?",
            element: <WikiCollectionPage />,
          },
          {
            path: "/t/:tenantId/library/wiki/graph",
            element: <WikiGraphPage />,
          },
          {
            path: "/t/:tenantId/documents/:documentId",
            element: <h1>Document</h1>,
          },
        ],
      },
    ],
    { initialEntries: [initial] },
  );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  // The shell's route loader caches the identity before any page renders.
  queryClient.setQueryData(teamHubIdentityQueryKey, runtime.seed.identity);
  const view = render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
        <ToastViewport />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { ...view, router, runtime, queryClient, pages };
}
describe("Wiki directory", () => {
  it("opens Wiki on the Wiki tab when pages exist and switches cleanly to the Profile tab", async () => {
    const { router } = await setup();
    expect(
      screen.getByRole("navigation", { name: "Wiki directory" }),
    ).toBeVisible();
    expect(await screen.findByRole("link", { name: /alpha/ })).toBeVisible();
    expect(screen.getByRole("tab", { name: "Wiki" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(
      screen.getByRole("heading", { name: "Wiki", level: 1 }),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("tab", { name: "Profile" }));
    expect(router.state.location.search).toBe("?tab=profile");
    expect(screen.getByRole("tab", { name: "Profile" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.queryByRole("button", { name: /Upload/ })).toBeNull();
    expect(
      await screen.findByRole("article", { name: "Profile content" }),
    ).toHaveTextContent("Existing personal profile");
    const details = screen.getByRole("complementary", {
      name: "Profile details",
    });
    // The page title is Wiki; the name appears once, in the details card.
    const name = within(details).getByRole("heading", { level: 2 }).textContent;
    expect(screen.getAllByRole("heading", { name })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Change cover" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Name" })).toBeNull();
    const content = screen.getByRole("article", { name: "Profile content" });
    expect(content).toHaveAttribute("data-editable", "false");
    expect(
      within(content)
        .getAllByRole("heading")
        .map((heading) => heading.textContent),
    ).toEqual(["Background"]);
    expect(
      screen.getByRole("complementary", { name: "Profile details" }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("tab", { name: "Wiki" }));
    expect(screen.getByRole("tab", { name: "Wiki" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(
      screen.queryByRole("article", { name: "Profile content" }),
    ).toBeNull();
  });
  it("shows the account name once, in the details card, not in the Profile body", async () => {
    await setup("/t/tenant-northstar/library/wiki/profile");
    const content = await screen.findByRole("article", {
      name: "Profile content",
    });
    expect(screen.getAllByRole("heading", { name: "Jenny Bin" })).toHaveLength(
      1,
    );
    expect(
      within(content).queryByRole("heading", { name: "Jenny Bin" }),
    ).toBeNull();
    expect(content).toHaveTextContent("Existing personal profile");
  });
  it("renders non-empty modules from their fields and hides empty modules", async () => {
    await setup(
      "/t/tenant-northstar/library/wiki/profile",
      profileDocument({
        background: {
          overview: "Runs research at Northstar.",
          points: [
            { title: "Current work", text: "Owns the roadmap.", items: [] },
          ],
          timeline: [],
        },
        communication_style: {
          overview: "# Not a heading *or emphasis*",
          points: [
            {
              title: "Meetings",
              text: "",
              items: ["Sends agendas first", "Writes follow-ups"],
            },
          ],
        },
      }),
    );
    const content = await screen.findByRole("article", {
      name: "Profile content",
    });
    await within(content).findByRole("heading", { name: "Background" });
    expect(
      within(content)
        .getAllByRole("heading")
        .map((heading) => [heading.tagName, heading.textContent]),
    ).toEqual([
      ["H2", "Background"],
      ["H2", "Communication style"],
    ]);
    const bullets = [
      ...content.querySelectorAll('[data-content-type="bulletListItem"]'),
    ].map((bullet) => bullet.textContent);
    expect(bullets).toEqual(
      expect.arrayContaining([
        "Current work: Owns the roadmap.",
        "Sends agendas first",
        "Writes follow-ups",
      ]),
    );
    expect(content).toHaveTextContent("# Not a heading *or emphasis*");
    expect(content).toHaveTextContent("Runs research at Northstar.");
  });
  it("renders all five module headings in order when populated", async () => {
    await setup(
      "/t/tenant-northstar/library/wiki/profile",
      profileDocument({
        communication_style: { overview: "Direct and clear.", points: [] },
        working_style: { overview: "Iterative and pragmatic.", points: [] },
        preferences: { overview: "Prefers concise summaries.", points: [] },
        writing_style: { overview: "Short structured sentences.", points: [] },
      }),
    );
    const content = await screen.findByRole("article", {
      name: "Profile content",
    });
    await within(content).findByRole("heading", { name: "Writing style" });
    expect(
      within(content)
        .getAllByRole("heading")
        .map((heading) => [heading.tagName, heading.textContent]),
    ).toEqual(moduleHeadings.map((heading) => ["H2", heading]));
  });
  it("renders the Background overview, then its timeline newest first", async () => {
    const place = "\u676d\u5dde";
    await setup(
      "/t/tenant-northstar/library/wiki/profile",
      profileDocument({
        background: {
          overview: "Avery leads research.",
          points: [],
          timeline: [
            {
              period: "2019.06–2020.01",
              organization: "Example Lab",
              place: "",
              role: "",
              description: "Built screening models.",
              details: [],
            },
            {
              period: "2026.02–Present",
              organization: "Example Co",
              place,
              role: "Product Manager",
              description: "Leads the voice product.",
              details: [
                "Owns the voice assistant launch.",
                "Works with the agent team.",
              ],
            },
          ],
        },
      }),
    );
    const content = await screen.findByRole("article", {
      name: "Profile content",
    });
    await within(content).findByRole("heading", { name: "Background" });
    const timeline = within(content).getByRole("list", { name: "Timeline" });
    const entries = [
      ...timeline.querySelectorAll(".wiki-profile-timeline-entry"),
    ].map((entry) => entry.textContent);
    expect(entries).toEqual([
      `2026.02–PresentExample Co · ${place}Product Manager`,
      "2019.06–2020.01Example Lab",
    ]);
    expect(within(content).queryByText("Leads the voice product.")).toBeNull();
    expect(
      within(content).queryByText("Owns the voice assistant launch."),
    ).toBeNull();
    const overview = within(content).getByText("Avery leads research.");
    expect(
      overview.compareDocumentPosition(timeline) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
  it("strips upper-bound markers across standalone and ranged periods while sorting newest first", async () => {
    const entry = (period: string, organization: string) => ({
      period,
      organization,
      place: "",
      role: "",
      description: "",
      details: [],
    });
    await setup(
      "/t/tenant-northstar/library/wiki/profile",
      profileDocument({
        background: {
          overview:
            "Avery leads research (\u22642020 internships, 2019\u2013\u22642023, SLA - <= 50ms, \u2264 3 bullets).",
          points: [],
          timeline: [
            entry("", "Blank Period Lab"),
            entry("Undated", "Undated Org"),
            entry("2020", "Example Co"),
            entry("\u22642020", "Example Lab"),
            entry("<=2020", "Second Lab"),
            entry("\u2013\u22642020", "Third Lab"),
            entry("2019\u2013\u22642024", "Research Org"),
            entry("\u20132024", "Recent Lab"),
            entry("2019\u2013Present", "Earlier Current"),
            entry("\u20132018", "Example University"),
            entry("2021\u2013Present", "Dated Current"),
            entry("Present", "Current Co"),
          ],
        },
      }),
    );
    const content = await screen.findByRole("article", {
      name: "Profile content",
    });
    const timeline = await within(content).findByRole("list", {
      name: "Timeline",
    });
    const entries = [
      ...timeline.querySelectorAll(".wiki-profile-timeline-entry"),
    ].map((item) => item.textContent);
    expect(entries).toEqual([
      "PresentCurrent Co",
      "2021\u2013PresentDated Current",
      "2019\u2013PresentEarlier Current",
      "\u20132024Recent Lab",
      "2019\u20132024Research Org",
      "2020Example Co",
      "\u20132020Example Lab",
      "\u20132020Second Lab",
      "\u20132020Third Lab",
      "\u20132018Example University",
      "Blank Period Lab",
      "UndatedUndated Org",
    ]);
    expect(content).toHaveTextContent(
      "Avery leads research (2020 internships, 2019\u20132023,",
    );
    expect(content).toHaveTextContent("\u2264 3 bullets).");
    expect(content.textContent).not.toMatch(
      /(?:[\u2264\u2266]|<=)\s*(?:19|20)\d{2}/,
    );

    try {
      await act(() => setLanguage("zh-CN"));
      const periods = [
        ...content.querySelectorAll(".wiki-profile-timeline-period"),
      ];
      expect(periods.slice(0, 4).map((item) => item.textContent)).toEqual([
        "\u81f3\u4eca",
        "2021\u2013\u81f3\u4eca",
        "2019\u2013\u81f3\u4eca",
        "\u20132024",
      ]);
    } finally {
      await act(() => setLanguage("en"));
    }
    expect(content).toHaveTextContent("2021\u2013Present");
  });
  it("collapses the date column when every timeline entry is undated", async () => {
    await setup(
      "/t/tenant-northstar/library/wiki/profile",
      profileDocument({
        background: {
          overview: "Avery leads research.",
          points: [],
          timeline: [
            {
              kind: "employment",
              period: "",
              organization: "Example Lab",
              place: "",
              role: "Intern",
              description: "",
              details: [],
            },
            {
              kind: "education",
              period: "",
              organization: "Example University",
              place: "",
              role: "BS",
              description: "",
              details: [],
            },
          ],
        },
      }),
    );
    const content = await screen.findByRole("article", {
      name: "Profile content",
    });
    const groups = content.querySelector(".wiki-profile-timeline-groups");
    expect(groups).toHaveClass("wiki-profile-timeline-groups-undated");
    expect(
      content.querySelectorAll(".wiki-profile-timeline-period"),
    ).toHaveLength(0);
    expect(content).toHaveTextContent("Example Lab");
    expect(content).toHaveTextContent("Example University");
  });
  it("separates Employment and Education sections newest first when entries carry kind", async () => {
    const entry = (
      kind: "employment" | "education",
      period: string,
      organization: string,
    ) => ({
      kind,
      period,
      organization,
      place: "",
      role: "",
      description: "",
      details: [],
    });
    await setup(
      "/t/tenant-northstar/library/wiki/profile",
      profileDocument({
        background: {
          overview: "Avery leads research.",
          points: [],
          timeline: [
            entry("education", "2011\u20132015", "Zhejiang University"),
            entry("employment", "2019\u2013\u22642024", "Research Org"),
            entry("employment", "Present", "Simplex AI"),
            entry("education", "2015\u20132019", "HKUST"),
            entry("employment", "\u20132024", "DeepSeek"),
          ],
        },
      }),
    );
    const content = await screen.findByRole("article", {
      name: "Profile content",
    });
    const employmentList = await within(content).findByRole("list", {
      name: "Employment",
    });
    const educationList = within(content).getByRole("list", {
      name: "Education",
    });
    expect(
      employmentList.compareDocumentPosition(educationList) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      [...employmentList.querySelectorAll(".wiki-profile-timeline-entry")].map(
        (item) => item.textContent,
      ),
    ).toEqual([
      "PresentSimplex AI",
      "\u20132024DeepSeek",
      "2019\u20132024Research Org",
    ]);
    expect(
      [...educationList.querySelectorAll(".wiki-profile-timeline-entry")].map(
        (item) => item.textContent,
      ),
    ).toEqual(["2015\u20132019HKUST", "2011\u20132015Zhejiang University"]);
  });
  it("renders only the populated section when a typed timeline has only Employment", async () => {
    await setup(
      "/t/tenant-northstar/library/wiki/profile",
      profileDocument({
        background: {
          overview: "Avery leads research.",
          points: [],
          timeline: [
            {
              kind: "employment",
              period: "Present",
              organization: "Simplex AI",
              place: "",
              role: "Founder",
              description: "",
              details: [],
            },
          ],
        },
      }),
    );
    const content = await screen.findByRole("article", {
      name: "Profile content",
    });
    expect(
      await within(content).findByRole("heading", { name: "Employment" }),
    ).toBeVisible();
    expect(
      within(content).queryByRole("heading", { name: "Education" }),
    ).toBeNull();
  });
  it("normalizes all upper-bound period variants for timeline display", async () => {
    const { formatTimelinePeriod, sanitizeProfileText } =
      await import("./wiki-profile-timeline");
    for (const [raw, cleaned] of [
      [
        "Held internships \u22642020 and worked 2019\u2013\u22642023 (SLA - <= 50ms).",
        "Held internships 2020 and worked 2019\u20132023 (SLA - <= 50ms).",
      ],
      [
        "Prefers replies in \u2264 3 bullets and keeps PRs <= 1000 lines (<= 10000 chars).",
        "Prefers replies in \u2264 3 bullets and keeps PRs <= 1000 lines (<= 10000 chars).",
      ],
    ] as const) {
      expect(sanitizeProfileText(raw)).toBe(cleaned);
    }
    for (const [stored, displayed] of [
      ["\u22642020", "\u20132020"],
      [" \u2264 2020 ", "\u20132020"],
      ["<=2020", "\u20132020"],
      ["\u22662020", "\u20132020"],
      ["\u2013\u22642020", "\u20132020"],
      ["-<= 2020", "\u20132020"],
      ["\u22642020.05", "\u20132020.05"],
      ["\u22642020-05", "\u20132020-05"],
      ["\u22642020-05-12", "\u20132020-05-12"],
      ["2019\u2013\u22642024", "2019\u20132024"],
      ["2019 - <= 2024", "2019\u20132024"],
      ["2019.06\u2013\u22642024.01", "2019.06\u20132024.01"],
      ["\u22642019\u20132024", "2019\u20132024"],
      ["\u22642019\u2013\u22642024", "2019\u20132024"],
      ["\u22642019-2024", "2019-2024"],
      ["\u22642019\u2013Present", "2019\u2013Present"],
      ["2018\u20132018", "2018"],
      ["2018-2018", "2018"],
      ["2018 - 2018", "2018"],
      ["2018\u2013\u22642018", "2018"],
      ["\u22642018\u20132018", "2018"],
      ["\u22642018\u2013\u22642018", "2018"],
      ["2019\u20132024", "2019\u20132024"],
      ["\u20132018", "\u20132018"],
      ["2020", "2020"],
      ["Present", "Present"],
    ] as const) {
      expect(formatTimelinePeriod(stored)).toBe(displayed);
    }
  });
  it("says the Profile is being written while an Agent builds it", async () => {
    await setup(
      "/t/tenant-northstar/library/wiki?tab=profile",
      undefined,
      {},
      {
        building_since: "2026-11-07T08:00:00Z",
      },
    );
    expect(await screen.findByText("Getting to know you…")).toBeVisible();
    expect(screen.queryByText("Add source", { selector: "button" })).toBeNull();
  });
  it("keeps the current Profile under the update card", async () => {
    await setup(
      "/t/tenant-northstar/library/wiki?tab=profile",
      undefined,
      {},
      {
        building_since: "2026-11-07T08:00:00Z",
        current: { profile: profileDocument() },
      },
    );
    expect(
      await screen.findByText("Another Me is updating your profile"),
    ).toBeVisible();
    expect(await screen.findByText("Existing personal profile")).toBeVisible();
  });
  it("filters a collection page by name", async () => {
    await setup("/t/tenant-northstar/library/wiki/projects");
    const main = screen.getByRole("main");
    const search = await within(main).findByRole("searchbox", {
      name: "Search projects",
    });
    expect(
      await within(main).findByRole("link", { name: /alpha/ }),
    ).toBeVisible();
    fireEvent.change(search, { target: { value: "BET" } });
    expect(within(main).getByText("1 of 2 projects")).toBeVisible();
    expect(within(main).queryByRole("link", { name: /alpha/ })).toBeNull();
    expect(within(main).getByRole("link", { name: /beta/ })).toBeVisible();
    fireEvent.click(
      within(main).getByRole("button", {
        name: translate(m.clearCollectionSearch, {
          label: translate(m.projects),
        }),
      }),
    );
    expect(search).toHaveValue("");
    expect(within(main).getByRole("link", { name: /alpha/ })).toBeVisible();
    fireEvent.change(search, { target: { value: "gamma" } });
    expect(within(main).getByText("0 of 2 projects")).toBeVisible();
    expect(within(main).getByText("No projects match “gamma”.")).toBeVisible();
    fireEvent.keyDown(search, { key: "Escape" });
    expect(search).toHaveValue("");
  });
  it("uses singular nouns when filtering single-item collections", async () => {
    const first = await setup(
      "/t/tenant-northstar/library/wiki/projects",
      undefined,
      { alpha: "projects/alpha.md", beta: "topics/beta.md" },
    );
    const firstMain = screen.getByRole("main");
    const projectSearch = await within(firstMain).findByRole("searchbox", {
      name: "Search projects",
    });
    expect(
      await within(firstMain).findByRole("link", { name: /alpha/ }),
    ).toBeVisible();
    fireEvent.change(projectSearch, { target: { value: "alpha" } });
    expect(within(firstMain).getByText("1 of 1 project")).toBeVisible();
    first.unmount();

    await setup("/t/tenant-northstar/library/wiki/clients", undefined, {
      alpha: "clients/alpha.md",
      beta: "topics/beta.md",
    });
    const secondMain = screen.getByRole("main");
    const companySearch = await within(secondMain).findByRole("searchbox", {
      name: "Search companies",
    });
    expect(
      await within(secondMain).findByRole("link", { name: /alpha/ }),
    ).toBeVisible();
    fireEvent.change(companySearch, { target: { value: "alpha" } });
    expect(within(secondMain).getByText("1 of 1 company")).toBeVisible();
  });
  it("filters a collection page by body text", async () => {
    await setup("/t/tenant-northstar/library/wiki/projects");
    const main = screen.getByRole("main");
    const search = await within(main).findByRole("searchbox", {
      name: "Search projects",
    });
    expect(
      await within(main).findByRole("link", { name: /alpha/ }),
    ).toBeVisible();
    fireEvent.change(search, { target: { value: "NORTHWIND" } });
    expect(within(main).queryByRole("link", { name: /alpha/ })).toBeNull();
    expect(within(main).getByRole("link", { name: /beta/ })).toBeVisible();
    expect(within(main).getByText(/Northwind delivery plan\./)).toBeVisible();
  });
  it("copies the collection as a Markdown list of absolute links", async () => {
    const writeText = stubClipboard(() => Promise.resolve());
    const { router } = await setup("/t/tenant-northstar/library/wiki/projects");
    const main = screen.getByRole("main");
    expect(
      await within(main).findByRole("link", { name: /alpha/ }),
    ).toBeVisible();

    fireEvent.click(within(main).getByRole("button", { name: "Copy list" }));

    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        [
          "# Projects",
          `- [alpha](${window.location.origin}/t/tenant-northstar/documents/alpha)`,
          `- [beta](${window.location.origin}/t/tenant-northstar/documents/beta)`,
        ].join("\n"),
      ),
    );
    expect(await screen.findByRole("status")).toHaveTextContent("Copied");
    expect(router.state.location.pathname).toBe(
      "/t/tenant-northstar/library/wiki/projects",
    );
  });
  it("copies only the pages the filter leaves", async () => {
    const writeText = stubClipboard(() => Promise.resolve());
    await setup("/t/tenant-northstar/library/wiki/projects");
    const main = screen.getByRole("main");
    const search = await within(main).findByRole("searchbox", {
      name: "Search projects",
    });
    fireEvent.change(search, { target: { value: "BET" } });

    fireEvent.click(within(main).getByRole("button", { name: "Copy list" }));

    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        [
          "# Projects",
          `- [beta](${window.location.origin}/t/tenant-northstar/documents/beta)`,
        ].join("\n"),
      ),
    );
  });
  it("disables Copy list while the collection is loading", async () => {
    await setup(
      "/t/tenant-northstar/library/wiki/projects",
      undefined,
      {},
      undefined,
      true,
    );
    const main = screen.getByRole("main");

    expect(
      within(main).getByRole("button", { name: "Copy list" }),
    ).toBeDisabled();
  });
  it("disables Copy list when the collection has no pages", async () => {
    await setup("/t/tenant-northstar/library/wiki/projects", undefined, {
      alpha: "topics/alpha.md",
      beta: "topics/beta.md",
    });
    const main = screen.getByRole("main");

    expect(
      await within(main).findByRole("heading", {
        name: "Projects fill in as you work",
      }),
    ).toBeVisible();
    expect(
      within(main).getByRole("button", { name: "Copy list" }),
    ).toBeDisabled();
  });
  it("uses display labels for empty People and Companies collections", async () => {
    const first = await setup(
      "/t/tenant-northstar/library/wiki/contacts",
      undefined,
      { alpha: "topics/alpha.md", beta: "topics/beta.md" },
    );
    const firstMain = screen.getByRole("main");
    expect(
      await within(firstMain).findByRole("heading", {
        name: "People fill in as you work",
      }),
    ).toBeVisible();
    expect(
      within(firstMain).queryByText("No generated contacts yet."),
    ).toBeNull();
    first.unmount();

    await setup("/t/tenant-northstar/library/wiki/clients", undefined, {
      alpha: "topics/alpha.md",
      beta: "topics/beta.md",
    });
    const secondMain = screen.getByRole("main");
    expect(
      await within(secondMain).findByRole("heading", {
        name: "Companies fill in as you work",
      }),
    ).toBeVisible();
    expect(
      within(secondMain).queryByText("No generated clients yet."),
    ).toBeNull();
  });
  it("reports a refused clipboard write", async () => {
    stubClipboard(() => Promise.reject(new Error("Clipboard is denied")));
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: vi.fn(() => false),
    });
    await setup("/t/tenant-northstar/library/wiki/projects");
    const main = screen.getByRole("main");
    expect(
      await within(main).findByRole("link", { name: /alpha/ }),
    ).toBeVisible();

    fireEvent.click(within(main).getByRole("button", { name: "Copy list" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Copy failed");
    expect(screen.queryByRole("status")).toBeNull();
  });
  it("records an opened Wiki page without another request", async () => {
    const { runtime } = await setup("/t/tenant-northstar/documents/alpha");
    expect(await screen.findByRole("link", { name: "beta" })).toBeVisible();

    await waitFor(() =>
      expect(readRecentWikiPages("account-jenny", "tenant-northstar")).toEqual([
        {
          id: "alpha",
          name: "alpha",
          openedAt: expect.any(String),
          path: "/t/tenant-northstar/documents/alpha",
        },
      ]),
    );
    expect(
      runtime.server.requestsTo("GET", "/v0/documents/{documentId}"),
    ).toHaveLength(1);
  });
  it("moves a page opened from the directory to the front of the list", async () => {
    await setup("/t/tenant-northstar/documents/alpha");
    fireEvent.click(await screen.findByRole("link", { name: "beta" }));

    await waitFor(() =>
      expect(
        readRecentWikiPages("account-jenny", "tenant-northstar").map(
          (row) => row.id,
        ),
      ).toEqual(["beta", "alpha"]),
    );
  });
  it("shows recently opened pages above the daily cards", async () => {
    writeRecentWikiPages("account-jenny", "tenant-northstar", [
      {
        id: "alpha",
        name: "Alpha notes",
        openedAt: "2026-08-23T00:00:00.000Z",
        path: "/t/tenant-northstar/documents/alpha",
      },
    ]);
    await setup("/t/tenant-northstar/library/wiki?tab=wiki");

    const strip = await screen.findByRole("region", {
      name: translate(m.recentlyOpenedPages),
    });
    expect(screen.getByRole("link", { name: "Alpha notes" })).toHaveAttribute(
      "href",
      "/t/tenant-northstar/documents/alpha",
    );
    const daily = await screen.findByText("Daily report");
    expect(
      strip.compareDocumentPosition(daily) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
  it("explains an empty collection instead of an empty search", async () => {
    // The seeded pages are all Projects, so Topics has none yet.
    await setup("/t/tenant-northstar/library/wiki/topics");
    expect(
      await screen.findByRole("heading", {
        name: "Topics fill in as you work",
      }),
    ).toBeVisible();
    expect(screen.queryByRole("searchbox")).toBeNull();
    // The Profile intro links the Wiki's guide; collections do not repeat it.
    expect(
      screen.queryByRole("link", { name: /How your Wiki learns/ }),
    ).toBeNull();
  });
  it.each(["projects", "topics", "contacts", "clients"])(
    "shows %s with Back and no directory",
    async (collection) => {
      await setup(`/t/tenant-northstar/library/wiki/${collection}`);
      expect(
        await screen.findByRole("link", { name: "Back to Wiki" }),
      ).toHaveAttribute("href", "/t/tenant-northstar/library/wiki?tab=wiki");
      expect(
        screen.queryByRole("navigation", { name: "Wiki directory" }),
      ).toBeNull();
      expect(screen.queryByRole("link", { name: "Home" })).toBeNull();
    },
  );
  it("locks a collection through opening files until Back to Wiki", async () => {
    const { router } = await setup("/t/tenant-northstar/documents/beta");
    const files = await screen.findByRole("navigation", {
      name: "Projects files",
    });
    expect(within(files).queryByRole("link", { name: "Home" })).toBeNull();
    fireEvent.click(await within(files).findByRole("link", { name: "alpha" }));
    await waitFor(() =>
      expect(router.state.location.pathname).toMatch(/documents\/alpha$/),
    );
    expect(
      screen.queryByRole("navigation", { name: "Wiki directory" }),
    ).toBeNull();
    expect(
      screen.getByRole("navigation", { name: "Projects files" }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Back to Wiki" }));
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        "/t/tenant-northstar/library/wiki",
      ),
    );
    expect(router.state.location.search).toBe("?tab=wiki");
    expect(
      screen.getByRole("complementary", { name: "Wiki sidebar" }),
    ).toBeVisible();
    expect(
      screen.getByRole("navigation", { name: "Wiki directory" }),
    ).toBeVisible();
  });
  it("lists the open page's own collection after following a link", async () => {
    // A Session page sits outside the collections, so the root directory shows.
    const { router } = await setup(
      "/t/tenant-northstar/documents/alpha",
      undefined,
      { alpha: "sessions/2026-10-12/alpha.md" },
    );
    const directory = await screen.findByRole("navigation", {
      name: "Wiki directory",
    });
    expect(
      within(directory).getByRole("link", { name: "Knowledge Graph" }),
    ).toHaveAttribute("href", "/t/tenant-northstar/library/wiki/graph");
    expect(
      within(directory).queryByRole("link", { name: "Timeline" }),
    ).toBeNull();
    fireEvent.click(within(directory).getByRole("link", { name: "Topics" }));
    // A link in a Topic then opens a Project page.
    await router.navigate("/t/tenant-northstar/documents/beta");
    const projects = await screen.findByRole("navigation", {
      name: "Projects files",
    });
    expect(within(projects).getByRole("link", { name: "beta" })).toBeVisible();
    expect(
      screen.queryByRole("navigation", { name: "Topics files" }),
    ).toBeNull();
  });
  it("persists Keep/Hide on TeamHub without deleting Documents and offers inline Undo", async () => {
    const { runtime, unmount, pages } = await setup(
      "/t/tenant-northstar/documents/alpha",
    );
    const keep = await screen.findByRole("button", {
      name: translate(m.keepPage, { title: "alpha" }),
    });
    await waitFor(() => expect(keep).toBeEnabled());
    fireEvent.click(keep);
    fireEvent.click(
      screen.getByRole("button", {
        name: translate(m.hidePage, { title: "beta" }),
      }),
    );
    const files = screen.getByRole("navigation", { name: "Projects files" });
    expect(within(files).getByRole("link", { name: "alpha" })).toBeVisible();
    expect(within(files).queryByText("Kept")).toBeNull();
    expect(
      within(files).queryByRole("button", {
        name: translate(m.keepPage, { title: "alpha" }),
      }),
    ).toBeNull();
    expect(
      within(files).queryByRole("button", {
        name: translate(m.hidePage, { title: "alpha" }),
      }),
    ).toBeNull();
    expect(within(files).queryByRole("link", { name: "beta" })).toBeNull();
    const status = within(files).getByRole("status");
    expect(status).toHaveTextContent(
      translate(m.hiddenPage, { title: "beta" }),
    );
    expect(
      within(status).getByRole("button", { name: translate(m.undo) }),
    ).toBeVisible();
    expect(
      runtime.server.requestsTo("DELETE", "/v0/documents/{documentId}"),
    ).toHaveLength(0);
    expect(pages).toHaveLength(2);
    await waitFor(() =>
      expect(
        runtime.server.requestsTo(
          "PUT",
          "/v0/tenants/{tenantId}/personal-wiki/display-states",
        ).length,
      ).toBeGreaterThanOrEqual(2),
    );
    unmount();
    window.localStorage.clear();
    await setup(
      "/t/tenant-northstar/documents/alpha",
      profileDocument(),
      {},
      undefined,
      false,
      runtime,
    );
    const restored = await screen.findByRole("navigation", {
      name: "Projects files",
    });
    expect(
      await within(restored).findByRole("link", { name: "alpha" }),
    ).toBeVisible();
    await waitFor(() => {
      expect(within(restored).queryByText("Kept")).toBeNull();
      expect(
        within(restored).queryByRole("button", {
          name: translate(m.keepPage, { title: "alpha" }),
        }),
      ).toBeNull();
      expect(
        within(restored).queryByRole("button", {
          name: translate(m.hidePage, { title: "alpha" }),
        }),
      ).toBeNull();
      expect(
        within(
          screen.getByRole("navigation", { name: "Projects files" }),
        ).queryByRole("link", { name: "beta" }),
      ).toBeNull();
    });
  });
  it("restores a hidden Wiki page immediately when clicking Undo", async () => {
    await setup("/t/tenant-northstar/documents/alpha");
    const hideBeta = await screen.findByRole("button", {
      name: translate(m.hidePage, { title: "beta" }),
    });
    await waitFor(() => expect(hideBeta).toBeEnabled());
    fireEvent.click(hideBeta);

    const files = screen.getByRole("navigation", { name: "Projects files" });
    expect(within(files).queryByRole("link", { name: "beta" })).toBeNull();
    const status = within(files).getByRole("status");
    expect(status).toHaveTextContent(
      translate(m.hiddenPage, { title: "beta" }),
    );

    fireEvent.click(
      within(status).getByRole("button", { name: translate(m.undo) }),
    );
    expect(
      await within(files).findByRole("link", { name: "beta" }),
    ).toBeVisible();
    expect(within(files).queryByRole("status")).toBeNull();
  });
  it("filters the open collection's files and highlights the match", async () => {
    const { runtime } = await setup("/t/tenant-northstar/documents/alpha");
    const files = await screen.findByRole("navigation", {
      name: "Projects files",
    });
    expect(
      await within(files).findByRole("link", { name: "alpha" }),
    ).toBeVisible();

    fireEvent.change(
      within(files).getByRole("searchbox", {
        name: translate(m.filterCollection, { label: translate(m.projects) }),
      }),
      { target: { value: "BET" } },
    );

    expect(within(files).queryByRole("link", { name: "alpha" })).toBeNull();
    const beta = within(files).getByRole("link", { name: "beta" });
    expect(within(beta).getByText("bet").tagName).toBe("MARK");
    expect(
      runtime.server.requestsTo(
        "GET",
        "/v0/tenants/{tenantId}/personal-wiki/documents",
      ),
    ).toHaveLength(1);
  });
  it("needs every word in the title and says when nothing matches", async () => {
    await setup("/t/tenant-northstar/documents/alpha");
    const files = await screen.findByRole("navigation", {
      name: "Projects files",
    });
    const filter = await within(files).findByRole("searchbox", {
      name: translate(m.filterCollection, { label: translate(m.projects) }),
    });

    fireEvent.change(filter, { target: { value: "alpha beta" } });

    expect(within(files).queryAllByRole("link")).toHaveLength(0);
    expect(
      within(files).getByText("No projects match “alpha beta”."),
    ).toBeVisible();
  });
  it("keeps the open page selected and restores the files when cleared", async () => {
    const { router } = await setup("/t/tenant-northstar/documents/alpha");
    const files = await screen.findByRole("navigation", {
      name: "Projects files",
    });
    const filter = await within(files).findByRole("searchbox", {
      name: translate(m.filterCollection, { label: translate(m.projects) }),
    });

    fireEvent.change(filter, { target: { value: "alpha" } });
    expect(within(files).getByRole("link", { name: "alpha" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(within(files).queryByRole("link", { name: "beta" })).toBeNull();
    expect(router.state.location.pathname).toBe(
      "/t/tenant-northstar/documents/alpha",
    );

    fireEvent.change(filter, { target: { value: "beta" } });
    fireEvent.click(within(files).getByRole("link", { name: "beta" }));
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        "/t/tenant-northstar/documents/beta",
      ),
    );
    expect(within(files).getByRole("link", { name: "beta" })).toHaveAttribute(
      "aria-current",
      "page",
    );

    fireEvent.click(
      within(files).getByRole("button", {
        name: translate(m.clearCollectionFilter, {
          label: translate(m.projects),
        }),
      }),
    );
    expect(filter).toHaveValue("");
    expect(
      await within(files).findByRole("link", { name: "alpha" }),
    ).toBeVisible();
  });
  it("starts another collection from its full list", async () => {
    const { router } = await setup(
      "/t/tenant-northstar/documents/alpha",
      undefined,
      { beta: "topics/beta.md" },
    );
    const projects = await screen.findByRole("navigation", {
      name: "Projects files",
    });
    expect(
      await within(projects).findByRole("link", { name: "alpha" }),
    ).toBeVisible();
    fireEvent.change(
      within(projects).getByRole("searchbox", {
        name: translate(m.filterCollection, { label: translate(m.projects) }),
      }),
      { target: { value: "alpha" } },
    );

    await router.navigate("/t/tenant-northstar/documents/beta");

    const topics = await screen.findByRole("navigation", {
      name: "Topics files",
    });
    expect(
      await within(topics).findByRole("link", { name: "beta" }),
    ).toBeVisible();
    expect(
      within(topics).getByRole("searchbox", {
        name: translate(m.filterCollection, { label: translate(m.topics) }),
      }),
    ).toHaveValue("");
  });
  it("keeps the filter out of browser storage", async () => {
    await setup("/t/tenant-northstar/documents/alpha");
    const files = await screen.findByRole("navigation", {
      name: "Projects files",
    });
    expect(
      await within(files).findByRole("link", { name: "alpha" }),
    ).toBeVisible();
    const before = Object.entries(window.localStorage).sort();
    fireEvent.change(
      within(files).getByRole("searchbox", {
        name: translate(m.filterCollection, { label: translate(m.projects) }),
      }),
      { target: { value: "beta" } },
    );

    expect(
      await within(files).findByRole("link", { name: "beta" }),
    ).toBeVisible();
    expect(Object.entries(window.localStorage).sort()).toEqual(before);
  });
  it("opens and focuses the filter with /", async () => {
    const { router, runtime } = await setup(
      "/t/tenant-northstar/documents/alpha",
    );
    const files = await screen.findByRole("navigation", {
      name: "Projects files",
    });
    const filter = await within(files).findByRole("searchbox", {
      name: translate(m.filterCollection, { label: translate(m.projects) }),
    });
    expect(filter).not.toHaveFocus();

    expect(fireEvent.keyDown(document.body, { key: "/" })).toBe(false);

    expect(filter).toHaveFocus();
    fireEvent.change(filter, { target: { value: "BET" } });
    expect(within(files).queryByRole("link", { name: "alpha" })).toBeNull();
    expect(
      await within(files).findByRole("link", { name: "beta" }),
    ).toBeVisible();
    expect(router.state.location.pathname).toBe(
      "/t/tenant-northstar/documents/alpha",
    );
    expect(
      runtime.server.requestsTo(
        "GET",
        "/v0/tenants/{tenantId}/personal-wiki/documents",
      ),
    ).toHaveLength(1);
  });
  it("leaves / to the filter once it has focus", async () => {
    await setup("/t/tenant-northstar/documents/alpha");
    const files = await screen.findByRole("navigation", {
      name: "Projects files",
    });
    const filter = await within(files).findByRole("searchbox", {
      name: translate(m.filterCollection, { label: translate(m.projects) }),
    });
    filter.focus();

    expect(fireEvent.keyDown(filter, { key: "/" })).toBe(true);

    expect(filter).toHaveFocus();
  });
  it("ignores / typed into another field", async () => {
    await setup("/t/tenant-northstar/documents/alpha");
    const files = await screen.findByRole("navigation", {
      name: "Projects files",
    });
    const filter = await within(files).findByRole("searchbox", {
      name: translate(m.filterCollection, { label: translate(m.projects) }),
    });
    const elsewhere = document.createElement("input");
    document.body.append(elsewhere);
    elsewhere.focus();

    expect(fireEvent.keyDown(elsewhere, { key: "/" })).toBe(true);

    elsewhere.remove();
    expect(filter).not.toHaveFocus();
  });
  it("ignores / during an IME composition", async () => {
    await setup("/t/tenant-northstar/documents/alpha");
    const files = await screen.findByRole("navigation", {
      name: "Projects files",
    });
    const filter = await within(files).findByRole("searchbox", {
      name: translate(m.filterCollection, { label: translate(m.projects) }),
    });
    const composing = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "/",
    });
    Object.defineProperty(composing, "isComposing", { value: true });

    window.dispatchEvent(composing);

    expect(composing.defaultPrevented).toBe(false);
    expect(filter).not.toHaveFocus();
  });
  it("ignores / with a modifier held", async () => {
    await setup("/t/tenant-northstar/documents/alpha");
    const files = await screen.findByRole("navigation", {
      name: "Projects files",
    });
    const filter = await within(files).findByRole("searchbox", {
      name: translate(m.filterCollection, { label: translate(m.projects) }),
    });

    expect(fireEvent.keyDown(document.body, { key: "/", metaKey: true })).toBe(
      true,
    );

    expect(filter).not.toHaveFocus();
  });
  it("ignores / while a dialog is open", async () => {
    await setup("/t/tenant-northstar/documents/alpha");
    const files = await screen.findByRole("navigation", {
      name: "Projects files",
    });
    const filter = await within(files).findByRole("searchbox", {
      name: translate(m.filterCollection, { label: translate(m.projects) }),
    });
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    const inside = document.createElement("button");
    dialog.append(inside);
    document.body.append(dialog);

    expect(fireEvent.keyDown(inside, { key: "/" })).toBe(true);

    dialog.remove();
    expect(filter).not.toHaveFocus();
  });
  it("clears the filter and leaves the field on Escape", async () => {
    await setup("/t/tenant-northstar/documents/alpha");
    const files = await screen.findByRole("navigation", {
      name: "Projects files",
    });
    const filter = await within(files).findByRole("searchbox", {
      name: translate(m.filterCollection, { label: translate(m.projects) }),
    });
    fireEvent.change(filter, { target: { value: "BET" } });
    expect(within(files).queryByRole("link", { name: "alpha" })).toBeNull();

    expect(fireEvent.keyDown(filter, { key: "Escape" })).toBe(false);

    expect(filter).toHaveValue("");
    expect(filter).not.toHaveFocus();
    expect(
      await within(files).findByRole("link", { name: "alpha" }),
    ).toBeVisible();
  });
  it("keeps Undo alive in an app toast when hiding the currently viewed Wiki page", async () => {
    const { router } = await setup("/t/tenant-northstar/documents/alpha");
    const hideAlpha = await screen.findByRole("button", {
      name: translate(m.hidePage, { title: "alpha" }),
    });
    await waitFor(() => expect(hideAlpha).toBeEnabled());
    fireEvent.click(hideAlpha);

    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        "/t/tenant-northstar/library/wiki/projects",
      ),
    );
    const projectsMain = screen.getByRole("main");
    expect(
      screen.getByRole("navigation", { name: "Projects files" }),
    ).toBeVisible();
    expect(
      within(projectsMain).queryByRole("link", { name: /alpha/ }),
    ).toBeNull();
    expect(
      within(projectsMain).getByRole("link", { name: /beta/ }),
    ).toBeVisible();

    const notifications = screen.getByRole("region", { name: "Notifications" });
    expect(notifications).toHaveTextContent(
      translate(m.hiddenPage, { title: "alpha" }),
    );
    fireEvent.click(
      within(notifications).getByRole("button", { name: translate(m.undo) }),
    );

    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        "/t/tenant-northstar/documents/alpha",
      ),
    );
    const files = await screen.findByRole("navigation", {
      name: "Projects files",
    });
    expect(within(files).getByRole("link", { name: "alpha" })).toBeVisible();
  });
  it("lists hidden Wiki pages in the directory and collection view and restores one or all", async () => {
    const { router } = await setup("/t/tenant-northstar/documents/alpha");
    const hideBeta = await screen.findByRole("button", {
      name: translate(m.hidePage, { title: "beta" }),
    });
    await waitFor(() => expect(hideBeta).toBeEnabled());
    fireEvent.click(hideBeta);

    const files = screen.getByRole("navigation", { name: "Projects files" });
    expect(within(files).queryByRole("link", { name: "beta" })).toBeNull();

    const hiddenToggle = within(files).getByRole("button", {
      name: translate(m.hiddenPagesToggle, { count: 1 }),
    });
    expect(hiddenToggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(hiddenToggle);
    expect(hiddenToggle).toHaveAttribute("aria-expanded", "true");

    const hiddenRegion = within(files).getByRole("region", {
      name: translate(m.hiddenPagesList),
    });
    fireEvent.click(
      within(hiddenRegion).getByRole("button", {
        name: translate(m.restorePage, { title: "beta" }),
      }),
    );
    expect(
      await within(files).findByRole("link", { name: "beta" }),
    ).toBeVisible();
    expect(
      within(files).queryByRole("region", {
        name: translate(m.hiddenPagesList),
      }),
    ).toBeNull();

    // Hide both pages (ending with the currently open one) and restore all from the collection view.
    fireEvent.click(
      within(files).getByRole("button", {
        name: translate(m.hidePage, { title: "beta" }),
      }),
    );
    fireEvent.click(
      within(files).getByRole("button", {
        name: translate(m.hidePage, { title: "alpha" }),
      }),
    );
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        "/t/tenant-northstar/library/wiki/projects",
      ),
    );
    const collectionMain = screen.getByRole("main");
    expect(
      within(collectionMain).getByText(translate(m.allPagesHidden)),
    ).toBeVisible();
    const collectionHiddenToggle = within(collectionMain).getByRole("button", {
      name: translate(m.hiddenPagesToggle, { count: 2 }),
    });
    fireEvent.click(collectionHiddenToggle);
    fireEvent.click(
      within(collectionMain).getByRole("button", {
        name: translate(m.restoreAll),
      }),
    );
    expect(
      await within(collectionMain).findByRole("link", { name: /alpha/ }),
    ).toBeVisible();
    expect(
      within(collectionMain).getByRole("link", { name: /beta/ }),
    ).toBeVisible();
    expect(
      within(collectionMain).queryByRole("region", {
        name: translate(m.hiddenPagesList),
      }),
    ).toBeNull();
  });
  it("filters hidden graph nodes and all their links without mutating the graph", () => {
    const result = filterWikiGraph(graph, {
      [wikiPageKey("projects/alpha.md")]: "delete",
    });
    expect(result.nodes.map((node) => node.id)).toEqual(["projects/beta"]);
    expect(result.edges).toEqual([]);
    expect(result.nodes[0]!.links).toEqual([]);
    expect(graph.nodes).toHaveLength(2);
    expect(graph.edges).toHaveLength(1);
  });

  it("labels the Wiki ideas collection as Idea notes in directory and collection search", async () => {
    await setup("/t/tenant-northstar/library/wiki/ideas", undefined, {
      alpha: "ideas/alpha.md",
      beta: "topics/beta.md",
    });
    const main = screen.getByRole("main");
    const search = await within(main).findByRole("searchbox", {
      name: "Search idea notes",
    });
    expect(
      await within(main).findByRole("link", { name: /alpha/ }),
    ).toBeVisible();
    fireEvent.change(search, { target: { value: "alpha" } });
    expect(within(main).getByText("1 of 1 idea note")).toBeVisible();
    fireEvent.change(search, { target: { value: "missing" } });
    expect(
      within(main).getByText("No idea notes match “missing”."),
    ).toBeVisible();
    expect(
      screen.getByRole("navigation", { name: "Idea notes files" }),
    ).toBeVisible();
  });

  it("hides empty ADRs and Runbooks in Everyday Mode directory while keeping populated collections", async () => {
    const runtime = await loggedInWikiRuntime();
    const project = wikiDocument("alpha", "alpha", "wiki_page");
    project.from[0]!.page_key = "projects/alpha.md";
    serveWikiDocuments(runtime).mockResolvedValue({
      items: [project],
      page: { has_more: false },
    });
    const modeValue = {
      ComposerTools: () => null,
      Invitation: () => null,
      busy: false,
      choose: vi.fn(),
      completed: vi.fn(),
      createRoom: vi.fn(),
      direct: true,
      explore: vi.fn(),
      inChat: false,
      invitation: undefined,
      invite: vi.fn(),
      markExplored: vi.fn(),
      openActions: vi.fn(),
      openSearch: vi.fn(),
      openSettings: vi.fn(),
      pending: 0,
      preview: false,
      reason: undefined,
      request: undefined,
      returnToChat: vi.fn(),
      rooms: [],
      setRequest: vi.fn(),
      showExplore: false,
      simple: true,
    };
    const router = createMemoryRouter(
      [
        {
          element: <LibraryLayout />,
          children: [
            {
              path: "/t/:tenantId/library/wiki/:collection?",
              element: <WikiCollectionPage />,
            },
          ],
        },
      ],
      { initialEntries: ["/t/tenant-northstar/library/wiki"] },
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(teamHubIdentityQueryKey, runtime.seed.identity);
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext value={modeValue}>
            <RouterProvider router={router} />
          </InterfaceContext>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    const nav = await screen.findByRole("navigation", {
      name: "Wiki directory",
    });
    expect(within(nav).getByRole("link", { name: "Projects" })).toBeVisible();
    expect(within(nav).queryByRole("link", { name: "ADRs" })).toBeNull();
    expect(within(nav).queryByRole("link", { name: "Runbooks" })).toBeNull();
  });

  it("redacts ENOENT when personal-wiki documents query fails in WikiDirectory", async () => {
    const runtime = await loggedInWikiRuntime();
    serveWikiDocuments(runtime).mockReturnValueOnce(
      teamHubErrorResponse(
        500,
        "STORAGE_UNAVAILABLE",
        "ENOENT: open /var/run/secret.sock",
      ),
    );
    const router = createMemoryRouter(
      [
        {
          element: <LibraryLayout />,
          children: [
            {
              path: "/t/:tenantId/library/wiki/:collection?",
              element: <WikiCollectionPage />,
            },
          ],
        },
      ],
      { initialEntries: ["/t/tenant-northstar/library/wiki/topics"] },
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(teamHubIdentityQueryKey, runtime.seed.identity);
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const filesNav = await screen.findByRole("navigation", {
      name: "Topics files",
    });
    const alert = await within(filesNav).findByRole("alert");
    expect(alert).toHaveTextContent("Wiki Documents are unavailable.");
    expect(alert.textContent).not.toMatch(/ENOENT|secret\.sock/i);
  });
});
