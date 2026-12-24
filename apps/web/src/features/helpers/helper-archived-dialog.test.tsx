import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { roomSurfaceMessages } from "@/features/rooms/room-surface.messages";
import { setLanguage, translate } from "@/i18n/language";

import { helperChatMsg } from "./chat.messages";
import {
  type ArchivedHelperListEntry,
  HelperArchivedDialog,
} from "./helper-archived-dialog";
import { helpersMessages } from "./helpers.messages";

function renderDialog() {
  render(
    <MemoryRouter>
      <HelperArchivedDialog
        items={[{ canRestore: true, name: "Scout", roomId: "room-1" }]}
        onClose={vi.fn()}
        tenantId="tenant-1"
      />
    </MemoryRouter>,
  );
  return screen.getByRole("searchbox", { name: "Find helper" });
}

describe("HelperArchivedDialog", () => {
  it.each(["en", "zh-CN"] as const)(
    "keeps each %s action tied to its helper after filtering, clearing and reordering",
    async (language) => {
      await setLanguage(language);
      const scout = { canRestore: true, name: "Scout", roomId: "room-a" };
      const planner = {
        actorId: "actor-b",
        canRestore: true,
        name: 'Annual planning <Q4> & "Sales" [West] / final review',
        roomId: "room-b",
      };
      const restore = translate(helperChatMsg.restoreHelperAction);
      const reuse = translate(helpersMessages.reuseExperienceAction);
      const view = translate(helpersMessages.archivedOpenAction);
      const onClose = vi.fn();
      const onRequestRestore = vi.fn();
      const onRequestReuse = vi.fn();
      const dialog = (items: ArchivedHelperListEntry[]) => (
        <MemoryRouter>
          <HelperArchivedDialog
            items={items}
            onClose={onClose}
            onRequestRestore={onRequestRestore}
            onRequestReuse={onRequestReuse}
            tenantId="tenant-1"
          />
        </MemoryRouter>
      );
      function checkRows(...items: ArchivedHelperListEntry[]) {
        const rows = screen.getAllByRole("listitem");
        expect(rows).toHaveLength(items.length);
        items.forEach(({ name }, index) => {
          const row = rows[index]!;
          expect(within(row).getByText(name)).toBeVisible();
          for (const action of [reuse, restore, view]) {
            const button = screen.getByRole("button", {
              name: `${action} ${name}`,
            });
            expect(row).toContainElement(button);
            expect(button.textContent).toBe(action);
          }
        });
      }

      const { rerender } = render(dialog([scout, planner]));
      checkRows(scout, planner);
      fireEvent.change(screen.getByRole("searchbox"), {
        target: { value: "west" },
      });
      checkRows(planner);
      fireEvent.click(
        screen.getByRole("button", {
          name: translate(roomSurfaceMessages.clearSearch),
        }),
      );
      checkRows(scout, planner);
      rerender(dialog([planner, scout]));
      checkRows(planner, scout);

      fireEvent.click(
        screen.getByRole("button", { name: `${restore} ${planner.name}` }),
      );
      expect(onRequestRestore).toHaveBeenCalledExactlyOnceWith(planner);
      expect(onClose).not.toHaveBeenCalled();
      fireEvent.click(
        screen.getByRole("button", { name: `${reuse} ${scout.name}` }),
      );
      expect(onRequestReuse).toHaveBeenCalledExactlyOnceWith(scout);
      expect(onClose).toHaveBeenCalledOnce();
    },
  );

  it("offers an inline clear for any input and returns focus to search", () => {
    const input = renderDialog();
    expect(screen.queryByRole("button", { name: "Clear search" })).toBeNull();
    fireEvent.change(input, { target: { value: "  " } });
    expect(screen.getByText("Scout")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Clear filter" })).toBeNull();
    const clear = screen.getByRole("button", { name: "Clear search" });
    clear.focus();
    fireEvent.click(clear);
    expect(input).toHaveValue("");
    expect(input).toHaveFocus();
    expect(clear).not.toBeInTheDocument();
  });

  it("restores the list from the no-match card in one click", () => {
    const input = renderDialog();
    fireEvent.change(input, { target: { value: "zzz-no-match" } });
    expect(screen.queryByText("Scout")).toBeNull();
    const reset = screen.getByRole("button", { name: "Clear filter" });
    reset.focus();
    fireEvent.click(reset);
    expect(input).toHaveValue("");
    expect(input).toHaveFocus();
    expect(screen.getByText("Scout")).toBeVisible();
    expect(reset).not.toBeInTheDocument();
  });
});
