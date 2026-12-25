// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { WorkspaceTreeContext } from "../library/workspace-tree";

import { ProfileReviewCardsPage } from "./profile-review-cards-page";

const tenantId = "tenant-northstar";

function renderPage() {
  const runtime = createTestTeamHubRuntime();
  const router = createMemoryRouter(
    [
      {
        element: (
          <TeamHubRuntimeProvider runtime={runtime}>
            <WorkspaceTreeContext
              value={{ open: false, setOpen: () => undefined }}
            >
              <ProfileReviewCardsPage />
            </WorkspaceTreeContext>
          </TeamHubRuntimeProvider>
        ),
        path: "/t/:tenantId/library/review-cards",
      },
    ],
    { initialEntries: [`/t/${tenantId}/library/review-cards`] },
  );
  render(<RouterProvider router={router} />);
  return runtime;
}

function fillCard() {
  fireEvent.change(screen.getByLabelText("Source title"), {
    target: { value: "Local Wiki" },
  });
  fireEvent.change(screen.getByLabelText("Prompt"), {
    target: { value: "What stays private?" },
  });
  fireEvent.change(screen.getByLabelText("Answer"), {
    target: { value: "The review cards stay in this browser." },
  });
  fireEvent.change(screen.getByLabelText("Source passage"), {
    target: { value: "Review cards stay in this browser." },
  });
  fireEvent.click(screen.getByRole("button", { name: "Confirm card" }));
}

afterEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
});

describe("ProfileReviewCardsPage", () => {
  it("creates a card, reveals it, rates it, and supports undo", () => {
    renderPage();

    fireEvent.click(screen.getAllByRole("button", { name: "New card" })[0]!);
    const editor = screen.getByTestId("review-card-editor");
    expect(editor.innerHTML).not.toContain("tracking-[0.14em]");
    expect(editor.innerHTML).not.toContain("uppercase");
    fillCard();

    expect(screen.getByText("What stays private?")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Reveal answer" }));
    expect(
      screen.getByText("The review cards stay in this browser."),
    ).toBeVisible();
    const goodButton = screen.getByRole("button", { name: "Good" });
    expect(goodButton.parentElement).toHaveClass(
      "grid-cols-2",
      "sm:grid-cols-4",
    );
    const cardArticle = goodButton.closest("article")!;
    expect(cardArticle.innerHTML).not.toContain("tracking-[0.12em]");
    fireEvent.click(goodButton);

    expect(screen.getByRole("tab", { name: "Due now (0)" })).toBeVisible();
    fireEvent.click(screen.getByRole("tab", { name: "All cards (1)" }));
    expect(screen.getByText("What stays private?")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Undo rating" }));
    fireEvent.click(screen.getByRole("tab", { name: "Due now (1)" }));
    expect(screen.getByText("What stays private?")).toBeVisible();
  });

  it("pauses and hides a card from review tabs", () => {
    renderPage();

    fireEvent.click(screen.getAllByRole("button", { name: "New card" })[0]!);
    fillCard();
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));

    expect(screen.getByRole("tab", { name: "Due now (0)" })).toBeVisible();
    fireEvent.click(screen.getByRole("tab", { name: "Paused (1)" }));
    fireEvent.click(screen.getByRole("button", { name: "Hide card" }));
    expect(screen.getByRole("tab", { name: "Paused (0)" })).toBeVisible();
    fireEvent.click(screen.getByRole("tab", { name: "All cards (0)" }));
    expect(screen.queryByText("What stays private?")).toBeNull();
  });
});
