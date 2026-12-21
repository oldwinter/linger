import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { downloadCodeBlock } from "./code-block-download-lingerx";
import { MessageMarkdown } from "./message-markdown";

vi.mock("./code-block-download-lingerx", async (original) => ({
  ...(await original<typeof import("./code-block-download-lingerx")>()),
  downloadCodeBlock: vi.fn(),
}));

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

it("downloads the entire collapsed snippet and restores the label without changing copy or expand", async () => {
  vi.useFakeTimers();
  const code = Array.from({ length: 30 }, (_, i) => "  line " + i).join("\n");
  const { container } = render(
    <MessageMarkdown authorKind="agent" body={`~~~dart\n${code}\n~~~`} />,
  );
  const button = screen.getByRole("button", { name: "Download snippet.dart" });
  fireEvent.click(button);
  expect(downloadCodeBlock).toHaveBeenCalledWith(code, "dart");
  expect(container.querySelector("code")).not.toHaveTextContent("line 29");
  expect(button).toHaveAccessibleName("Downloaded snippet.dart");
  expect(screen.getByRole("button", { name: "Copy code" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Expand" })).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1500);
  });
  expect(button).toHaveAccessibleName("Download snippet.dart");
});

it("reports an unavailable download and allows retry", () => {
  vi.mocked(downloadCodeBlock).mockImplementationOnce(() => {
    throw new Error("unavailable");
  });
  render(<MessageMarkdown authorKind="agent" body={"~~~\nplain\n~~~"} />);
  const button = screen.getByRole("button", { name: "Download snippet.txt" });
  fireEvent.click(button);
  expect(button).toHaveAccessibleName("Could not download snippet.txt");
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Could not download snippet.txt",
  );
  expect(button.querySelector("svg")).toHaveClass("text-app-danger");
  fireEvent.click(button);
  expect(button).toHaveAccessibleName("Downloaded snippet.txt");
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(button.querySelector("svg")).not.toHaveClass("text-app-danger");
});
