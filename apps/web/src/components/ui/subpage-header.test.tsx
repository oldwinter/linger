import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import { SubpageHeader } from "./subpage-header";

describe("SubpageHeader", () => {
  it("renders a top-left ghost Back link before the H1 heading with Town focus ring and typography", () => {
    render(
      <MemoryRouter>
        <SubpageHeader
          actions={<button type="button">Refresh</button>}
          backLabel="Back to Library"
          backTo="/t/tenant-northstar/library"
          className="border-b pb-4"
          description="Quiet receipts distilled from your recent notes."
          eyebrow="Monthly archive"
          title="Monthly ticket stubs"
        />
      </MemoryRouter>,
    );

    const header = screen.getByRole("banner");
    expect(header).toHaveClass("border-b", "pb-4");

    const backLink = screen.getByRole("link", { name: "Back to Library" });
    expect(backLink).toHaveAttribute("href", "/t/tenant-northstar/library");
    expect(backLink).toHaveClass(
      "min-h-8",
      "focus-visible:ring-2",
      "focus-visible:ring-ring",
    );
    expect(backLink.querySelector('svg[aria-hidden="true"]')).not.toBeNull();

    const heading = screen.getByRole("heading", {
      level: 1,
      name: "Monthly ticket stubs",
    });
    expect(heading).toHaveClass(
      "text-2xl",
      "font-semibold",
      "tracking-tight",
      "text-app-ink",
    );
    // Back link always precedes the H1 in document and focus order.
    expect(
      backLink.compareDocumentPosition(heading) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    expect(screen.getByText("Monthly archive")).toBeVisible();
    expect(
      screen.getByText("Quiet receipts distilled from your recent notes."),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeVisible();
  });

  it("omits optional eyebrow, description, leading, and actions slots when not provided", () => {
    render(
      <MemoryRouter>
        <SubpageHeader
          backLabel="Back to chats"
          backTo="/t/tenant-northstar/rooms"
          title="Catch up"
        />
      </MemoryRouter>,
    );

    expect(screen.getByRole("link", { name: "Back to chats" })).toHaveAttribute(
      "href",
      "/t/tenant-northstar/rooms",
    );
    expect(
      screen.getByRole("heading", { level: 1, name: "Catch up" }),
    ).toBeVisible();
    expect(screen.getByRole("banner").querySelectorAll("p")).toHaveLength(0);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("renders a leading control beside the Back link when supplied", () => {
    render(
      <MemoryRouter>
        <SubpageHeader
          backLabel="Back to Library"
          backTo="/t/tenant-northstar/library"
          leading={<button type="button">Open Library pages</button>}
          title="This day"
        />
      </MemoryRouter>,
    );

    const trigger = screen.getByRole("button", { name: "Open Library pages" });
    const backLink = screen.getByRole("link", { name: "Back to Library" });
    expect(
      trigger.compareDocumentPosition(backLink) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
});
