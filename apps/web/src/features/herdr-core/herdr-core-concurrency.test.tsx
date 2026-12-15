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

import { HerdrCoreWorkbench } from "./herdr-core-workbench";
import { LaunchTerminalDialog } from "./launch-terminal-dialog";
import { TerminalLightView } from "./terminal-light-view";
import { createMockClient, sampleTerminal } from "./terminal-test-fixtures";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("Herdr Core synchronous concurrency locks (#1281)", () => {
  it("deduplicates same-frame double-clicks on LaunchTerminalDialog submit", async () => {
    const launchDeferred = createDeferred<void>();
    const onLaunch = vi.fn(() => launchDeferred.promise);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <LaunchTerminalDialog
          defaultCwd="/workspace/linger"
          inline
          machines={[]}
          onClose={vi.fn()}
          onLaunch={onLaunch}
          templates={[]}
        />
      </QueryClientProvider>,
    );

    const submitBtn = screen.getByRole("button", { name: /^open terminal$/i });
    fireEvent.click(submitBtn);
    fireEvent.click(submitBtn);

    expect(onLaunch).toHaveBeenCalledTimes(1);
    launchDeferred.resolve();
    await waitFor(() => expect(onLaunch).toHaveBeenCalledTimes(1));
  });

  it("deduplicates same-frame double-clicks on HerdrCoreWorkbench launchTerminal", async () => {
    const launchDeferred = createDeferred<{
      terminal: ReturnType<typeof sampleTerminal>;
    }>();
    const launchTerminal = vi.fn(() => launchDeferred.promise);
    const client = createMockClient({ launchTerminal });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <HerdrCoreWorkbench
          client={client}
          computerId="comp-1"
          roomId="room-1"
        />
      </QueryClientProvider>,
    );

    const openLaunchBtn = await screen.findByRole("button", {
      name: /new terminal/i,
    });
    fireEvent.click(openLaunchBtn);

    const submitBtn = await screen.findByRole("button", { name: /^launch$/i });
    fireEvent.click(submitBtn);
    fireEvent.click(submitBtn);

    await waitFor(() => expect(launchTerminal).toHaveBeenCalledTimes(1));
    launchDeferred.resolve({
      terminal: sampleTerminal({ address: "t-new", name: "t-new" }),
    });
    await waitFor(() => expect(launchTerminal).toHaveBeenCalledTimes(1));
  });

  it("deduplicates same-frame double-clicks on TerminalLightView Remove and Confirm Kill", async () => {
    const removeDeferred = createDeferred<void>();
    const killDeferred = createDeferred<Record<string, unknown>>();
    const removeTerminal = vi.fn(() => removeDeferred.promise);
    const killTerminal = vi.fn(() => killDeferred.promise);
    const client = createMockClient({ removeTerminal, killTerminal });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const finishedTerm = sampleTerminal({
      address: "t-finished",
      name: "finished-job",
      state: "finished",
    });

    const finishedView = render(
      <QueryClientProvider client={queryClient}>
        <TerminalLightView
          canWrite
          client={client}
          onRefreshList={vi.fn()}
          onToggleWrite={vi.fn()}
          terminal={finishedTerm}
        />
      </QueryClientProvider>,
    );

    const removeBtn = screen.getByRole("button", { name: /^remove$/i });
    fireEvent.click(removeBtn);
    fireEvent.click(removeBtn);
    expect(removeTerminal).toHaveBeenCalledTimes(1);
    removeDeferred.resolve();
    await waitFor(() => expect(removeTerminal).toHaveBeenCalledTimes(1));
    finishedView.unmount();

    const liveTerm = sampleTerminal({
      address: "t-live",
      name: "live-job",
      state: "live",
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TerminalLightView
          canWrite
          client={client}
          onRefreshList={vi.fn()}
          onToggleWrite={vi.fn()}
          terminal={liveTerm}
        />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: /^kill$/i }));
    const confirmKillBtn = screen.getByRole("button", {
      name: /^confirm kill$/i,
    });
    fireEvent.click(confirmKillBtn);
    fireEvent.click(confirmKillBtn);
    expect(killTerminal).toHaveBeenCalledTimes(1);
    killDeferred.resolve({ ok: true });
    await waitFor(() => expect(killTerminal).toHaveBeenCalledTimes(1));
  });
});
