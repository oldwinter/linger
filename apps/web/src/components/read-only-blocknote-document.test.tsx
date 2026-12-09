import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ReadOnlyBlockNoteDocument } from "./read-only-blocknote-document";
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
    expect(view.container.querySelector(".mermaid-svg-preview")).toHaveStyle({
      aspectRatio: "320 / 120",
    });
    expect(
      view.container.querySelector(".room-document-mermaid__source"),
    ).not.toBeVisible();
    expect(screen.queryByRole("button", { name: "Source" })).toBeNull();
    expect(
      screen.queryByRole("combobox", { name: "Code block language" }),
    ).toBeNull();
    expect(
      screen.getByRole("button", { name: "Zoom diagram in" }),
    ).toBeVisible();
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

  it("shows the newest five Interaction History entries until View more, and the whole Change Log", () => {
    const entries = Array.from(
      { length: 7 },
      (_, index) =>
        `- 2026-10-0${7 - index}: Call ${index + 1} [R${index + 1}].`,
    );
    const view = render(
      <ReadOnlyBlockNoteDocument
        ariaLabel="Wiki page"
        presentation="knowledge"
        markdown={[
          "Casey leads hardware [R1][R2]. Owns the hardware prototype [R3].",
          "",
          "## Interaction History",
          "",
          ...entries,
          "",
          "## Change Log",
          "",
          "- 2026-10-07 Update 1.",
          "- 2026-10-06 Update 2.",
        ].join("\n")}
      />,
    );
    const article = screen.getByRole("article", { name: "Wiki page" });
    expect(article.textContent).not.toMatch(/\[R\d/u);
    expect(screen.getByText(/Casey leads hardware\./u)).toBeVisible();
    expect(screen.getByText("Call 5.", { exact: false })).toBeVisible();
    expect(screen.getByText("Call 6.", { exact: false })).not.toBeVisible();
    expect(screen.getByText("Call 7.", { exact: false })).not.toBeVisible();
    expect(screen.getByText("Update 2.", { exact: false })).toBeVisible();
    expect(
      view.container.querySelector(".knowledge-change-log-date"),
    ).toHaveTextContent("2026-10-07");
    expect(
      view.container.querySelectorAll(
        ".bn-block-outer.knowledge-change-log-entry",
      ),
    ).toHaveLength(2);
    expect(
      view.container.querySelectorAll(".knowledge-change-log-entry--last"),
    ).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "View more" })).toHaveLength(
      1,
    );

    act(() => screen.getByRole("button", { name: "View more" }).click());
    expect(screen.getByText("Call 7.", { exact: false })).toBeVisible();
    act(() => screen.getByRole("button", { name: "Show less" }).click());
    expect(screen.getByText("Call 7.", { exact: false })).not.toBeVisible();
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
