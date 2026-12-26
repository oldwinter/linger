import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import {
  createDocumentTestRuntime,
  seedRoomUpload,
} from "@/test/document-scenarios";
import { DocumentVersionPreview } from "./document-version-preview";

describe("Document Version knowledge presentation", () => {
  it.each(["wiki_source", "wiki_page", "room"] as const)(
    "uses knowledge presentation only for generated Wiki pages, not %s sources",
    async (bindingKind) => {
      const runtime = createDocumentTestRuntime();

      const document = await seedRoomUpload(
        runtime,
        `presentation-${bindingKind}`,
        {
          file: new File(
            ["# Original\n\n## Sources\n\nKeep this."],
            "original.md",
            {
              type: "text/markdown",
            },
          ),
          representationFormat: "markdown",
        },
        "tenant-northstar",
      );
      render(
        <DocumentVersionPreview
          client={runtime.client}
          document={{
            ...document,
            from: [{ binding_kind: bindingKind, context_id: "context" }],
          }}
        />,
      );
      const title = await screen.findByText("Original");
      expect(
        title
          .closest(".read-only-blocknote-document")!
          .className.includes("read-only-blocknote-document--knowledge"),
      ).toBe(bindingKind === "wiki_page");
    },
  );

  it("forwards documentTitle, pageResource, and onRequestLintFix through ArtifactContentRendererLoader", async () => {
    localStorage.clear();
    const runtime = createDocumentTestRuntime();
    const markdown = [
      "---",
      'type: "Project"',
      'title: "Alpha"',
      "lint_warnings:",
      "  - id: lint_published_1",
      '    claim: "Date mismatch"',
      '    concern: "May 1 vs July 9"',
      '    source_ref: "projects/alpha.md:L3"',
      "    source_line: 3",
      "    severity: high",
      '    checked_by: "qwen3-14b (heterogeneous)"',
      "---",
      "",
      "# Alpha",
      "",
      "Launch plan paragraph.",
    ].join("\n");

    const document = await seedRoomUpload(
      runtime,
      "presentation-wiki-lint-forwarding",
      {
        file: new File([markdown], "alpha.md", { type: "text/markdown" }),
        representationFormat: "markdown",
      },
      "tenant-northstar",
    );
    const onRequestLintFix = vi.fn(
      async (_warning: unknown, _prompt: string) => {},
    );

    render(
      <DocumentVersionPreview
        client={runtime.client}
        document={{
          ...document,
          from: [
            {
              binding_kind: "wiki_page",
              context_id: "wiki-1",
              page_key: "projects/alpha.md",
            },
          ],
          title: "Alpha",
        }}
        documentTitle="Alpha"
        onRequestLintFix={onRequestLintFix}
        pageResource="projects/alpha.md"
      />,
    );

    // Same-page lint jump button renders via forwarded pageResource.
    expect(
      await screen.findByRole("button", {
        name: /Jump to source.*projects\/alpha\.md:L3/u,
      }),
    ).toBeVisible();
    // Duplicate H1 matching documentTitle is stripped while body remains visible.
    expect(screen.getByText("Launch plan paragraph.")).toBeVisible();
    expect(
      screen.queryByRole("heading", { level: 1, name: "Alpha" }),
    ).toBeNull();

    // Clicking Request fix invokes the forwarded onRequestLintFix callback with page title.
    fireEvent.click(screen.getByRole("button", { name: /^Request fix for / }));
    await waitFor(() => {
      expect(onRequestLintFix).toHaveBeenCalledTimes(1);
    });
    expect(onRequestLintFix.mock.calls[0]?.[0]).toMatchObject({
      id: "lint_published_1",
      sourceRef: "projects/alpha.md:L3",
    });
    expect(onRequestLintFix.mock.calls[0]?.[1]).toContain("Alpha");
    expect(await screen.findByText("Fix requested")).toBeVisible();
  }, 15_000);
});
