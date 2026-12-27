import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { setExperimentalFeatureEnabled } from "@/features/labs/experimental-features-store";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { closeTearOff, openTearOff } from "./tear-off";
import { setTearOffCardLoaderForTest, TearOffHost } from "./tear-off-host";

it("loads the editor on demand, retries a failed import and keeps the source text out of cache keys", async () => {
  setExperimentalFeatureEnabled(undefined, "tear-off-pinned-cards", true);
  const runtime = createTestTeamHubRuntime();
  const tenantId = runtime.seed.tenant.id;
  const client = new QueryClient();
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  const failedLoad = vi.fn(async () => {
    throw new Error("Editor unavailable");
  });
  setTearOffCardLoaderForTest(failedLoad);
  const view = render(
    <QueryClientProvider client={client}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <TearOffHost tenantId={tenantId} rooms={[]} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  try {
    expect(failedLoad).not.toHaveBeenCalled();
    const text = "private excerpt without measurements";
    act(() => openTearOff({ tenantId, roomId: "r", messageId: "m", text }));
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(failedLoad).toHaveBeenCalledTimes(1);
    setTearOffCardLoaderForTest(null);
    fireEvent.click(retry);
    await screen.findByText(/This template needs/);
    expect(
      JSON.stringify(
        client
          .getQueryCache()
          .getAll()
          .map((q) => q.queryKey),
      ),
    ).not.toContain(text);
  } finally {
    setTearOffCardLoaderForTest(null);
    view.unmount();
    closeTearOff();
    client.clear();
    open.mockRestore();
  }
});
