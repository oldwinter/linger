import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { defineGlobalProperty } from "@/test/global-properties";
import { setLanguage } from "@/i18n/language";
import uxMobile390ZhCn from "@/i18n/locales/lingerx/ux-mobile-390.zh-CN.json";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  DECISION_DRAFTS_STORAGE_KEY,
  readLocalDecisionDrafts,
} from "./decision-draft-storage";
import { DecisionDraftDialog } from "./decision-draft-dialog";

describe("DecisionDraftDialog", () => {
  beforeEach(() => {
    const values = new Map<string, string>();
    defineGlobalProperty(window, "localStorage", {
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

  afterEach(async () => {
    await setLanguage("en");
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

    fireEvent.click(screen.getByRole("button", { name: /^Reopen draft: / }));
    expect(screen.getByDisplayValue("Option A")).toBeInTheDocument();
    expect(screen.getByText(/Snapshots \(1\)/)).toBeInTheDocument();
  });

  it("localizes defaults, placeholders, and verdicts in zh-CN and uses Town semantic tokens", async () => {
    await setLanguage("zh-CN");
    const { container } = render(
      <MemoryRouter>
        <DecisionDraftDialog
          initialSelection={{
            content: `${"🚀".repeat(63)}📌✅🛡️`,
            sourceLabel: "",
          }}
          onClose={() => undefined}
          tenantId="tenant-redacted"
        />
      </MemoryRouter>,
    );

    const dialogBody = screen.getByTestId("decision-draft-dialog");
    expect(dialogBody.innerHTML).not.toContain("text-amber-700");
    expect(dialogBody.innerHTML).not.toContain("bg-emerald-100");
    expect(dialogBody.innerHTML).not.toContain("text-emerald-800");

    // No raw English "Unknown" placeholder or verdict leaks in zh-CN.
    const scoreInputs = dialogBody.querySelectorAll<HTMLInputElement>(
      'input[id^="decision-score-"]',
    );
    expect(scoreInputs.length).toBeGreaterThan(0);
    for (const input of scoreInputs) {
      expect(input.placeholder).toBe(zhCN.decisionDraft.evidenceUnknown);
      expect(input.placeholder).not.toBe("Unknown");
    }

    expect(
      screen.getByText(uxMobile390ZhCn.uxMobile390.verdictNonePassing),
    ).toBeInTheDocument();
    expect(
      screen.getByDisplayValue(
        uxMobile390ZhCn.uxMobile390.optionWithLetter.replace("{letter}", "A"),
      ),
    ).toBeInTheDocument();

    // Passing score pill uses Town semantic success surface/text and tabular-nums.
    const firstOptionCard = dialogBody.querySelector<HTMLElement>(
      '[data-testid^="decision-option-"]',
    )!;
    const optionScoreInputs =
      firstOptionCard.querySelectorAll<HTMLInputElement>(
        'input[id^="decision-score-"]',
      );
    fireEvent.change(optionScoreInputs[0]!, { target: { value: "10" } });
    fireEvent.change(optionScoreInputs[1]!, { target: { value: "90" } });
    const optionComboboxes =
      firstOptionCard.querySelectorAll<HTMLButtonElement>(
        'button[role="combobox"]',
      );
    expect(optionComboboxes.length).toBeGreaterThan(0);
    for (const combobox of optionComboboxes) {
      fireEvent.click(combobox);
      fireEvent.click(
        await screen.findByRole("option", {
          name: zhCN.decisionDraft.evidenceMeasured,
        }),
      );
    }
    const scorePill = firstOptionCard.querySelector("span.rounded-full");
    expect(scorePill).toHaveClass(
      "tabular-nums",
      "bg-app-status-success-surface",
      "text-app-status-success-text",
    );
    expect(container.innerHTML).not.toContain("bg-emerald-100");
  });
});
