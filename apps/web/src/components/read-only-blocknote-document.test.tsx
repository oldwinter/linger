import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { scrollToDocumentAnchor } from "./document-anchor-links";
import { extractRenderedDocumentHeadings } from "./document-headings";
import { ReadOnlyBlockNoteDocument } from "./read-only-blocknote-document";
import * as language from "@/i18n/language";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import { serveMermaidRuntime } from "@/test/mermaid-runtime";

describe("ReadOnlyBlockNoteDocument", () => {
  beforeEach(() => {
    serveMermaidRuntime((source) =>
      source.startsWith("invalid")
        ? new Error("Invalid diagram")
        : '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 120"><text>Diagram</text></svg>',
    );
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
  });
  afterEach(() => {
    resetLanguageForTest();
    cleanup();
    vi.unstubAllGlobals();
  });
  it("renders knowledge Mermaid as a diagram without source or editor chrome", async () => {
    const view = render(
      <ReadOnlyBlockNoteDocument
        ariaLabel="Wiki page"
        presentation="knowledge"
        markdown={"```mermaid\nsequenceDiagram\n  User->>Agent: Hi\n```"}
      />,
    );
    expect(await screen.findByTitle("Mermaid diagram preview")).toBeVisible();
    expect(
      view.container.querySelector(".room-document-mermaid__source"),
    ).not.toBeVisible();
    expect(screen.queryByRole("button", { name: "Source" })).toBeNull();
  });

  it("reports a Mermaid error without showing raw source in reading mode", async () => {
    const view = render(
      <ReadOnlyBlockNoteDocument
        ariaLabel="Wiki page"
        presentation="knowledge"
        markdown={"```mermaid\ninvalid diagram\n```"}
      />,
    );
    expect(
      await screen.findByText("Mermaid syntax error: Invalid diagram"),
    ).toBeVisible();
    expect(
      view.container.querySelector(".room-document-mermaid__source"),
    ).not.toBeVisible();
  });

  it("preserves the stored Wiki headings across language switches and reopening", async () => {
    const page = (
      <ReadOnlyBlockNoteDocument
        ariaLabel="English page"
        presentation="knowledge"
        markdown={[
          "## Basic Info",
          "",
          "- Organization: Alpha",
          "",
          "## Open Items",
          "",
          "- Follow up.",
          "",
          "## Closed Items",
          "",
          "- Done.",
        ].join("\n")}
      />
    );
    const mounted = render(page);
    await act(async () => {
      await setLanguage("zh-CN");
    });
    expect(screen.getByText("Basic Info")).toBeVisible();
    expect(screen.getByRole("tab", { name: "Open Items (1)" })).toBeVisible();
    mounted.unmount();
    render(page);
    expect(screen.getByText("Basic Info")).toBeVisible();
    expect(screen.getByText("Organization: Alpha")).toBeVisible();
    expect(screen.getByRole("tab", { name: "Closed Items (1)" })).toBeVisible();
  });

  const localizedPage = (
    <ReadOnlyBlockNoteDocument
      ariaLabel="Project page"
      presentation="knowledge"
      markdown={
        '---\n{"type":"Project","language":"zh-CN"}\n---\n\n## Basic Info\n\n- Organization: Alpha'
      }
    />
  );

  it("waits for the page catalog before mounting the editor", async () => {
    render(localizedPage);
    expect(screen.queryByRole("article")).toBeNull();
    expect(await screen.findByText("\u57fa\u672c\u4fe1\u606f")).toBeVisible();
    expect(language.getLanguage()).toBe("en");
  });

  it("opens another page in the same language with its localized headings on the first render", async () => {
    const first = render(localizedPage);
    const heading = "\u57fa\u672c\u4fe1\u606f";
    expect(await screen.findByText(heading)).toBeVisible();
    first.unmount();

    render(
      <ReadOnlyBlockNoteDocument
        ariaLabel="Another project"
        presentation="knowledge"
        markdown={
          "---\nlanguage: zh-CN\n---\n\n## Basic Info\n\n- Organization: Beta"
        }
      />,
    );
    expect(screen.getByText(heading)).toBeVisible();
    expect(screen.getByText("Beta", { exact: false })).toBeVisible();
  });

  it("falls back to source labels on a catalog error and retries on reopening", async () => {
    vi.spyOn(language, "loadTranslation").mockRejectedValueOnce(
      new Error("Offline"),
    );
    const first = render(localizedPage);
    expect(await screen.findByText("Basic Info")).toBeVisible();
    first.unmount();
    render(localizedPage);
    expect(await screen.findByText("\u57fa\u672c\u4fe1\u606f")).toBeVisible();
  });

  it("renders fixed markers using the stored language across interface changes", async () => {
    const view = render(
      <ReadOnlyBlockNoteDocument
        ariaLabel="Localized page"
        presentation="knowledge"
        markdown={[
          "---",
          '{"type":"Project","language":"zh-CN"}',
          "---",
          "",
          "## Basic Info",
          "",
          "- Organization: SimplexAI",
          "- Email: owner@example.com",
          "",
          "## Project Directions",
          "",
          "##### Direction: Voice Runtime",
          "",
          "Owner: Zheng",
          "",
          "## Open Items",
          "",
          "- Verify audio reconnect.",
          "",
          "## Closed Items",
          "",
          "- 2026-12-10: Shipped compaction.",
        ].join("\n")}
      />,
    );

    expect(await screen.findByText("\u57fa\u672c\u4fe1\u606f")).toBeVisible();
    await act(async () => {
      await setLanguage("zh-CN");
    });
    await act(async () => {
      await setLanguage("en");
    });
    expect(view.container).toHaveTextContent("SimplexAI");
    expect(view.container).toHaveTextContent("Verify audio reconnect.");

    // Basic Info -> \u57fa\u672c\u4fe1\u606f, Organization -> \u7ec4\u7ec7, Email -> \u90ae\u7bb1
    expect(screen.getByText("\u57fa\u672c\u4fe1\u606f")).toBeVisible();
    expect(screen.getByText("\u7ec4\u7ec7")).toBeVisible();
    expect(screen.getByText("\u90ae\u7bb1")).toBeVisible();
    // Owner: -> \u8d1f\u8d23\u4eba\uff1a
    expect(screen.getByText("\u8d1f\u8d23\u4eba\uff1a")).toBeVisible();
    // Open Items (1) -> \u5f85\u5904\u7406 (1), Closed Items (1) -> \u5df2\u5b8c\u7ed3 (1)
    expect(
      screen.getByRole("tab", { name: /\u5f85\u5904\u7406 \(1\)/u }),
    ).toBeVisible();
    expect(
      screen.getByRole("tab", { name: /\u5df2\u5b8c\u7ed3 \(1\)/u }),
    ).toBeVisible();

    // TOC extraction skips hidden source labels & direction dates while canonical anchors still resolve
    const headings = extractRenderedDocumentHeadings(view.container);
    expect(headings.map((h) => h.text)).toEqual([
      "\u57fa\u672c\u4fe1\u606f",
      "\u9879\u76ee\u65b9\u5411",
      "Voice Runtime",
    ]);
    const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    expect(scrollToDocumentAnchor(view.container, "#basic-info")).toBe(true);
    expect(
      scrollToDocumentAnchor(view.container, "#direction-voice-runtime"),
    ).toBe(true);
    expect(scroll).toHaveBeenCalledTimes(2);
    scroll.mockRestore();
  });

  it("preserves whitespace for case-variant English prefixes and ignores H1 titles matching section names", () => {
    const view = render(
      <ReadOnlyBlockNoteDocument
        ariaLabel="Overview page"
        presentation="knowledge"
        markdown={[
          "# Overview",
          "",
          "## Project Summary",
          "",
          "Current Goal: Launch v2.",
          "",
          "## Project Directions",
          "",
          "##### Direction: Latency Tuning",
          "",
          "owner: Zheng",
          "",
          "Last updated: 2026-12-10",
          "",
          "## Related",
          "",
          "- [Voice](voice.md)",
          "",
          "## Change Log",
          "",
          "- 2026-12-10 Internal write.",
        ].join("\n")}
      />,
    );

    expect(screen.getByText("Current Goal: Launch v2.")).toBeVisible();
    expect(screen.getByText("owner: Zheng")).toBeVisible();
    expect(screen.getByText("Voice")).toBeVisible();
    expect(screen.queryByText("Internal write.")).toBeNull();
    expect(
      extractRenderedDocumentHeadings(view.container).map((h) => h.text),
    ).toEqual([
      "Overview",
      "Project Summary",
      "Project Directions",
      "Latency Tuning",
      "Related",
    ]);
  });

  it("renders Markdown through BlockNote without editable UI", () => {
    render(
      <ReadOnlyBlockNoteDocument
        ariaLabel="Shared document"
        markdown={
          "# Architecture\n\n- TeamHub owns state\n- Web renders projections"
        }
      />,
    );

    const document = screen.getByRole("article", { name: "Shared document" });
    expect(document).toHaveAttribute("data-content-renderer", "blocknote");
    expect(document).toHaveAttribute("data-editable", "false");
    expect(document.querySelector('[contenteditable="true"]')).toBeNull();
    expect(screen.getByRole("heading", { name: "Architecture" })).toBeVisible();
    expect(screen.getByText("TeamHub owns state")).toBeVisible();
  });

  it("does not create network-capable media from untrusted Markdown", () => {
    render(
      <ReadOnlyBlockNoteDocument
        ariaLabel="Safe document"
        markdown={"![Customer chart](https://tracker.example.test/pixel.png)"}
      />,
    );

    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(screen.getByText("Customer chart")).toBeVisible();
  });

  it.each(["png", "jpeg", "gif", "webp"])(
    "renders embedded Base64 %s images without a preview base URL",
    (format) => {
      const url = `data:image/${format};base64,aGVsbG8=`;
      render(
        <ReadOnlyBlockNoteDocument
          ariaLabel="Embedded document"
          markdown={`![Embedded chart](${url})`}
        />,
      );
      expect(
        screen.getByRole("img", { name: "Embedded chart" }),
      ).toHaveAttribute("src", url);
    },
  );

  it.each([
    "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
    "data:text/html;base64,PGgxPkhlbGxvPC9oMT4=",
    "data:image/png,plain-text",
    "data:image/png;base64,invalid!",
    "data:image/png;base64,a",
  ])("omits unsupported or malformed embedded image %s", (url) => {
    render(
      <ReadOnlyBlockNoteDocument
        ariaLabel="Embedded document"
        markdown={`![Rejected chart](${url})`}
      />,
    );
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
  });

  it("renders ambiguous network paths as text even with a custom Wiki resolver", () => {
    render(
      <ReadOnlyBlockNoteDocument
        ariaLabel="Wiki"
        markdown={
          "[Mixed](/\\example.com/a.md) [Network](//example.com/a.md) [Rewritten](./a.md) [Safe](./b.md)"
        }
        presentation="knowledge"
        resolveLink={(ref) => (ref === "./a.md" ? "/\\example.com/a.md" : ref)}
      />,
    );
    for (const name of ["Mixed", "Network", "Rewritten"]) {
      expect(screen.queryByRole("link", { name })).toBeNull();
      expect(screen.getByText(new RegExp(name))).toBeVisible();
    }
    expect(screen.getByRole("link", { name: "Safe" })).toHaveAttribute(
      "href",
      "./b.md",
    );
  });

  it("loads only relative images inside the Room preview snapshot", () => {
    render(
      <ReadOnlyBlockNoteDocument
        ariaLabel="Room document"
        assetBaseUrl="https://preview.example.test/v0/document-previews/token/readme.md"
        markdown={
          "![Local chart](./images/chart.png)\n\n![Outside](../../healthz)\n\n[Guide](./guide.md) [Escape](../../healthz)"
        }
      />,
    );

    expect(screen.getByRole("img", { name: "Local chart" })).toHaveAttribute(
      "src",
      "https://preview.example.test/v0/document-previews/token/images/chart.png",
    );
    expect(screen.queryByRole("img", { name: "Outside" })).toBeNull();
    expect(screen.getByText("Outside")).toBeVisible();
    expect(screen.getByRole("link", { name: "Guide" })).toHaveAttribute(
      "href",
      "https://preview.example.test/v0/document-previews/token/guide.md",
    );
    expect(screen.queryByRole("link", { name: "Escape" })).toBeNull();
    expect(screen.getByText("Escape")).toBeVisible();
  });

  it("resolves relative Markdown assets in the entry's parent folder when the preview capability URL uses a percent-encoded slash filename", () => {
    render(
      <ReadOnlyBlockNoteDocument
        ariaLabel="Nested Room document"
        assetBaseUrl="https://preview.example.test/v0/document-previews/token/site%2Freadme.md"
        markdown={
          "![Sibling chart](./images/chart.png)\n\n![Escape](../../healthz)"
        }
      />,
    );

    expect(screen.getByRole("img", { name: "Sibling chart" })).toHaveAttribute(
      "src",
      "https://preview.example.test/v0/document-previews/token/images/chart.png",
    );
    expect(screen.queryByRole("img", { name: "Escape" })).toBeNull();
  });

  it("keeps single-tilde ranges literal while rendering double-tilde strikethrough", () => {
    const view = render(
      <ReadOnlyBlockNoteDocument
        ariaLabel="Range document"
        markdown={"Forecast 13~23℃, takes 1~2 hours, drop ~~deprecated~~."}
      />,
    );

    const strikes = view.container.querySelectorAll("s, del");
    expect(strikes).toHaveLength(1);
    expect(strikes[0]).toHaveTextContent("deprecated");
    expect(
      screen.getByText("Forecast 13~23℃, takes 1~2 hours, drop", {
        exact: false,
      }),
    ).toBeVisible();
  });

  it("renders inline provenance chips, lazy-loads the Nightly Wiki Lint strip, and highlights in-page line jumps", async () => {
    localStorage.clear();
    const scrollIntoView = vi.spyOn(HTMLElement.prototype, "scrollIntoView");

    const markdown = [
      "---",
      'type: "Project"',
      'title: "Alpha"',
      'resource: "projects/alpha.md"',
      "sources:",
      "  - id: R1",
      '    href: "architecture-lessons.md:L18-27"',
      '    label: "Architecture Lessons"',
      "  - id: R2",
      '    href: "/t/t1/rooms/r1/chat?message=m42"',
      '    label: "Launch Room"',
      "lint_warnings:",
      "  - id: lint_date_conflict",
      '    claim: "Launch date conflict"',
      '    concern: "States both May 1 and July 9"',
      '    source_ref: "projects/alpha.md:L3"',
      "    source_line: 3",
      "    severity: high",
      '    checked_by: "llama-3.3-8b (heterogeneous)"',
      "---",
      "",
      "Intro paragraph.",
      "",
      "Launch target is May 1 [R1] and confirmed in chat [R2].",
      "",
      "Follow-up references ^[projects/alpha.md:L3] and safe [blocked](javascript:alert(1)).",
    ].join("\n");

    const view = render(
      <ReadOnlyBlockNoteDocument
        ariaLabel="Alpha Wiki"
        documentTitle="Alpha"
        markdown={markdown}
        presentation="knowledge"
        resolveLink={(ref) =>
          ref.startsWith("architecture-lessons.md")
            ? "/t/t1/documents/doc_arch#L18-27"
            : null
        }
      />,
    );

    // Lazy-loaded Nightly Wiki Lint strip appears in knowledge presentation.
    expect(
      await screen.findByRole("heading", { name: "Nightly Wiki Lint" }),
    ).toBeVisible();
    expect(screen.getByText("Launch date conflict")).toBeVisible();

    // Resolvable provenance chips render as clickable links with data-provenance-chip.
    const r1Link = screen.getByRole("link", { name: "R1" });
    expect(r1Link).toHaveAttribute("href", "/t/t1/documents/doc_arch#L18-27");
    expect(r1Link).toHaveAttribute("data-provenance-chip", "true");

    const r2Link = screen.getByRole("link", { name: "R2" });
    expect(r2Link).toHaveAttribute("href", "/t/t1/rooms/r1/chat?message=m42");
    expect(r2Link).toHaveAttribute("data-provenance-chip", "true");

    // Unsafe javascript: protocol link is stripped to plain text.
    expect(screen.queryByRole("link", { name: "blocked" })).toBeNull();
    expect(screen.getByText("blocked", { exact: false })).toBeVisible();

    // Clicking Jump to source highlights and scrolls the referenced block.
    const jumpButton = screen.getByRole("button", {
      name: /Jump to source.*projects\/alpha\.md:L3/u,
    });
    act(() => {
      jumpButton.click();
    });
    expect(
      view.container.querySelector('[data-provenance-highlighted="true"]'),
    ).not.toBeNull();
    expect(scrollIntoView).toHaveBeenCalled();
  });

  it("does not render Nightly Wiki Lint strip in default presentation", () => {
    const markdown = [
      "---",
      "lint_warnings:",
      "  - id: lint_1",
      '    claim: "Conflict"',
      '    concern: "Detail"',
      '    source_ref: "projects/alpha.md:L1"',
      "    severity: high",
      '    checked_by: "llama-3.3-8b"',
      "---",
      "",
      "Default view text.",
    ].join("\n");

    render(
      <ReadOnlyBlockNoteDocument ariaLabel="Plain doc" markdown={markdown} />,
    );
    expect(
      screen.queryByRole("heading", { name: "Nightly Wiki Lint" }),
    ).toBeNull();
  });

  it("preserves relative .md/#L provenance hrefs when assetBaseUrl is set, honors pageResource and prefers-reduced-motion, and resets lint strip state across pages", async () => {
    localStorage.clear();
    const scrollIntoView = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => ({
        matches: true,
        media: "(prefers-reduced-motion: reduce)",
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      })),
    );

    const alphaMarkdown = [
      "---",
      'type: "Project"',
      'title: "Alpha"',
      "lint_warnings:",
      "  - id: lint_alpha_1",
      '    claim: "Alpha date conflict"',
      '    concern: "May 1 vs July 9"',
      '    source_ref: "projects/alpha.md:L3"',
      "    source_line: 3",
      "    severity: high",
      '    checked_by: "llama-3.3-8b (heterogeneous)"',
      "---",
      "",
      "Intro paragraph.",
      "",
      "Architecture notes live at ^[topics/architecture.md:L18-27].",
    ].join("\n");

    const betaMarkdown = [
      "---",
      'type: "Topic"',
      'title: "Architecture"',
      "lint_warnings:",
      "  - id: lint_arch_1",
      '    claim: "Architecture conflict"',
      '    concern: "Two port numbers"',
      '    source_ref: "#L2"',
      "    severity: medium",
      '    checked_by: "llama-3.3-8b (heterogeneous)"',
      "---",
      "",
      "Architecture body.",
    ].join("\n");

    const view = render(
      <ReadOnlyBlockNoteDocument
        ariaLabel="Alpha"
        assetBaseUrl="https://preview.example.test/v0/document-previews/token/projects/alpha.md"
        documentTitle="Alpha"
        markdown={alphaMarkdown}
        pageResource="projects/alpha.md"
        presentation="knowledge"
      />,
    );

    expect(
      await screen.findByRole("heading", { name: "Nightly Wiki Lint" }),
    ).toBeVisible();

    // `assetBaseUrl` must NOT hijack `.md` / `#L` provenance links in knowledge mode.
    const archChip = screen.getByRole("link", {
      name: "topics/architecture.md:L18-27",
    });
    expect(archChip).toHaveAttribute("href", "topics/architecture.md#L18-27");
    expect(archChip).toHaveAttribute("data-provenance-chip", "true");

    // `pageResource` prop enables same-page jump even without `resource:` frontmatter,
    // and respects prefers-reduced-motion (`behavior: "auto"`).
    const jumpButton = screen.getByRole("button", {
      name: /Jump to source.*projects\/alpha\.md:L3/u,
    });
    act(() => {
      jumpButton.click();
    });
    expect(scrollIntoView).toHaveBeenCalledWith({
      behavior: "auto",
      block: "center",
    });

    // Collapse the strip on Alpha, then navigate to Architecture -> strip remounts expanded.
    act(() => {
      screen.getByRole("button", { name: "Hide checks" }).click();
    });
    expect(screen.queryByText("Alpha date conflict")).toBeNull();

    view.rerender(
      <ReadOnlyBlockNoteDocument
        ariaLabel="Architecture"
        assetBaseUrl="https://preview.example.test/v0/document-previews/token/topics/architecture.md"
        documentTitle="Architecture"
        markdown={betaMarkdown}
        pageResource="topics/architecture.md"
        presentation="knowledge"
      />,
    );
    expect(await screen.findByText("Architecture conflict")).toBeVisible();
  });
});
