import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it } from "vitest";

import {
  DECISION_DRAFTS_STORAGE_KEY,
  readLocalDecisionDrafts,
} from "./decision-draft-storage";
import { DecisionDraftDialog } from "./decision-draft-dialog";

describe("DecisionDraftDialog", () => {
  beforeEach(() => {
    const values = new Map<string, string>();
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      value: {
        clear: () => values.clear(),
        getItem: (key: string) => values.get(key) ?? null,
        key: (index: number) => [...values.keys()][index] ?? null,
        get length() {
          return values.size;
        },
        removeItem: (key: string) => values.delete(key),
        setItem: (key: string, value: string) => values.set(key, value),
      },
    });
  });

  it("keeps citations, supports undo and clear, and reopens a saved snapshot", () => {
    render(
      <MemoryRouter>
        <DecisionDraftDialog
          initialSelection={{
            content: "A reversible pilot keeps the measured risk low.",
            sourceLabel: "Redacted discussion",
            sourceMessageId: "message-redacted",
            sourceRoomId: "room-redacted",
          }}
          onClose={() => undefined}
          tenantId="tenant-redacted"
        />
      </MemoryRouter>,
    );

    expect(screen.getByText(/A reversible pilot/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open source 1" })).toHaveAttribute(
      "href",
      "/t/tenant-redacted/rooms/room-redacted/chat?message=message-redacted",
    );

    const titleInput = screen
      .getAllByLabelText("Decision draft")
      .find((element) => element instanceof HTMLInputElement)!;
    fireEvent.change(titleInput, { target: { value: "Pilot choice" } });
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(titleInput).toHaveValue(
      "A reversible pilot keeps the measured risk low.",
    );

    fireEvent.click(screen.getByRole("button", { name: "Save snapshot" }));
    const storedAfterSnapshot = readLocalDecisionDrafts();
    expect(storedAfterSnapshot).toHaveLength(1);
    expect(storedAfterSnapshot[0]?.snapshots).toHaveLength(1);
    expect(window.localStorage.getItem(DECISION_DRAFTS_STORAGE_KEY)).toContain(
      "snapshot-",
    );

    fireEvent.click(screen.getByRole("button", { name: "Clear draft" }));
    expect(screen.queryByDisplayValue("Option A")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(screen.getByDisplayValue("Option A")).toBeInTheDocument();
    expect(screen.getByText(/Snapshots \(1\)/)).toBeInTheDocument();
  });
});
