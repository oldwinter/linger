// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useProviderKeyForm } from "./provider-key-form";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function StackedKeyHarness({
  save,
}: {
  save: (apiKey: string) => Promise<unknown>;
}) {
  const form = useProviderKeyForm({
    label: "Provider API key",
    save,
  });
  return (
    <div>
      {form.fields}
      {form.actions}
    </div>
  );
}

function renderWithQuery(ui: React.ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>,
  );
}

describe("useProviderKeyForm", () => {
  it("allows toggling visibility on an unsaved draft and clears after saving", async () => {
    const save = vi.fn().mockResolvedValue({ ok: true });
    renderWithQuery(<StackedKeyHarness save={save} />);

    const input = screen.getByLabelText("Provider API key");
    expect(input).toHaveAttribute("type", "password");
    fireEvent.change(input, { target: { value: "fresh-key-123" } });
    fireEvent.click(screen.getByRole("button", { name: "Show API key" }));
    expect(input).toHaveAttribute("type", "text");

    fireEvent.click(screen.getByRole("button", { name: "Save key" }));
    await waitFor(() => expect(save).toHaveBeenCalledWith("fresh-key-123"));
    expect(input).toHaveValue("");
    expect(input).toHaveAttribute("type", "password");
  });

  it("deduplicates same-tick double submits and unlocks after failure and success", async () => {
    let rejectFirst!: (reason: Error) => void;
    let resolveSecond!: (value: unknown) => void;
    const save = vi
      .fn<(apiKey: string) => Promise<unknown>>()
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      )
      .mockResolvedValue({ ok: true });

    renderWithQuery(<StackedKeyHarness save={save} />);

    const input = screen.getByLabelText("Provider API key");
    fireEvent.change(input, { target: { value: "xai-test-key" } });
    const submitButton = screen.getByRole("button", { name: "Save key" });

    // Rapid same-tick double click before React re-renders isPending=true.
    fireEvent.click(submitButton);
    fireEvent.click(submitButton);

    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save).toHaveBeenCalledWith("xai-test-key");

    // Reject first attempt and confirm the lock releases for retry.
    rejectFirst(new Error("Temporary network error"));
    expect(await screen.findByText("Temporary network error")).toBeVisible();

    const retryButton = screen.getByRole("button", { name: "Save key" });
    fireEvent.click(retryButton);
    fireEvent.click(retryButton);
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));

    resolveSecond({ ok: true });
    await waitFor(() => expect(input).toHaveValue(""));

    // Confirm a subsequent save still works after the lock settles on success.
    fireEvent.change(input, { target: { value: "xai-next-key" } });
    fireEvent.click(screen.getByRole("button", { name: "Save key" }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(3));
    expect(save).toHaveBeenLastCalledWith("xai-next-key");
  });
});
