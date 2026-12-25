import type {
  FileOrganizer,
  OrganizerView,
} from "@linger/service-kit/file-organizer";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import OrganizerDialog from "./organizer-dialog";

afterEach(cleanup);
const view: OrganizerView = {
  token: "one",
  folder: "Inbox",
  page: 0,
  more: false,
  batches: [],
  plan: {
    skipped: 0,
    rules: [
      {
        group: "Documents",
        folder: "Documents",
        prefix: "",
        tidy: true,
        enabled: true,
      },
    ],
    items: [
      {
        group: "Documents",
        source: "two words.txt",
        folder: "Documents",
        name: "two-words.txt",
        state: "pending",
      },
    ],
  },
};
const button = (name: string | RegExp) => screen.getByRole("button", { name });
function open(invoke: FileOrganizer) {
  return render(
    <OrganizerDialog
      tenantId="t"
      computerId="c"
      invoke={invoke}
      onClose={vi.fn()}
    />,
  );
}

it("requires a fresh preview after editing and passes only the current token for moves", async () => {
  const invoke = vi.fn<FileOrganizer>().mockResolvedValueOnce({ view });
  const { unmount } = open(invoke);
  expect(invoke).not.toHaveBeenCalled();
  expect(button("Choose folder")).toHaveAttribute("data-voice-risk", "never");
  fireEvent.click(button("Choose folder"));
  const input = await screen.findByLabelText("Subfolder");
  expect(screen.getByText("Documents/two-words.txt")).toBeVisible();
  fireEvent.change(input, { target: { value: "Reading" } });
  expect(button(/Review moves/)).toBeDisabled();
  expect(screen.queryByText("Documents/two-words.txt")).toBeNull();
  invoke.mockResolvedValueOnce({ view: { ...view, token: "two" } });
  fireEvent.click(button("Refresh preview"));
  expect(invoke).toHaveBeenLastCalledWith(
    expect.objectContaining({
      action: "preview",
      rules: [expect.objectContaining({ folder: "Reading" })],
    }),
  );
  const move = await screen.findByRole("button", { name: /Review moves/ });
  expect(move).toHaveAttribute("data-voice-risk", "never");
  invoke.mockResolvedValueOnce({
    code: "changed",
    view: { ...view, plan: undefined, token: "three" },
  });
  fireEvent.click(move);
  expect(invoke).toHaveBeenLastCalledWith({ action: "run", token: "two" });
  expect(await screen.findByRole("alert")).toHaveTextContent(/preview again/);
  expect(screen.queryByRole("button", { name: /Review moves/ })).toBeNull();
  invoke.mockResolvedValueOnce({});
  unmount();
  expect(invoke).toHaveBeenLastCalledWith({ action: "close", token: "three" });
});

it("blocks conflicts, excludes individual files, and offers safe partial undo retry", async () => {
  const item = view.plan!.items[0]!;
  const invoke = vi.fn<FileOrganizer>().mockResolvedValueOnce({
    view: {
      ...view,
      plan: { ...view.plan!, items: [{ ...item, issue: "occupied" }] },
      batches: [
        {
          id: "id",
          created: 100,
          undoing: true,
          items: [{ ...item, state: "moved", issue: "changed" }],
        },
      ],
    },
  });
  open(invoke);
  fireEvent.click(button("Choose folder"));
  const checkbox = await screen.findByRole("checkbox", {
    name: /two words.txt/,
  });
  expect(button(/Review moves/)).toBeDisabled();
  expect(button(/^Retry undo for batch from /)).toHaveAttribute(
    "data-voice-risk",
    "never",
  );
  fireEvent.click(checkbox);
  invoke.mockResolvedValueOnce({ view });
  fireEvent.click(button("Save rules"));
  expect(invoke).toHaveBeenLastCalledWith(
    expect.objectContaining({ action: "save", exclude: ["two words.txt"] }),
  );
  expect(await screen.findByRole("status")).toHaveTextContent(
    "Group rules saved",
  );
  invoke.mockResolvedValue({});
});
